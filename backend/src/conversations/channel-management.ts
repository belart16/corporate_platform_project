import { BadRequestException, Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Req } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import type { PoolClient } from 'pg';
import { currentUser } from '../auth/session.js';
import { db, transaction } from '../db.js';
import { fields, numberId, text, uuid } from '../http.js';
import { channelSteward } from '../integrations/zulip/channel-steward.js';
import { individual, zulip } from '../integrations/zulip/client.js';

const manageable = `FROM app_user actor JOIN department d ON actor.permission_director OR EXISTS (
  SELECT 1 FROM permission_delegation p WHERE p.user_id = actor.id AND p.department_id = d.id
    AND p.operation = 'department_channels' AND p.revoked_at IS NULL
) WHERE actor.id = $1 AND actor.active AND NOT actor.technician`;

async function managedChannel(id: number, actor: string, client: PoolClient | typeof db = db) {
  const { rows: [channel] } = await client.query<{ name: string; department_id: string }>(
    `SELECT c.name, c.department_id FROM department_channel c
    WHERE c.id = $2 AND c.department_id IN (SELECT d.id ${manageable})`, [actor, id]
  );
  if (!channel) throw new NotFoundException();
  return channel;
}

@Controller('api/v1/channel-management')
export class ChannelManagementController {
  @Get()
  async list(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    const [departments, channels] = await Promise.all([
      db.query(`SELECT d.id, d.name ${manageable} ORDER BY d.name`, [user.id]),
      db.query(`SELECT c.id::integer, c.name, c.department_id FROM department_channel c
        WHERE c.department_id IN (SELECT d.id ${manageable}) ORDER BY c.name`, [user.id])
    ]);
    return { director: user.permission_director, departments: departments.rows, channels: channels.rows };
  }

  @Post()
  async create(@Req() request: IncomingMessage, @Body() input: unknown) {
    const user = await currentUser(request);
    const data = fields(input, ['departmentId', 'name']);
    const departmentId = uuid(data.departmentId);
    const name = text(data.name, 60).trim();
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock_shared(840093)');
      if (!(await client.query(`SELECT 1 ${manageable} AND d.id = $2`, [user.id, departmentId])).rowCount) {
        throw new ForbiddenException();
      }
      const { externalId: creator } = await individual(user.id, client);
      const credential = await channelSteward();
      const group = JSON.stringify({ direct_members: [credential.externalId], direct_subgroups: [] });
      const body = new URLSearchParams({ name, subscribers: JSON.stringify([creator]), invite_only: 'true', history_public_to_subscribers: 'false',
        can_add_subscribers_group: group, can_remove_subscribers_group: group });
      await currentUser(request, client);
      const { id } = await zulip<{ id: number }>('channels/create', credential, { method: 'POST', body });
      await client.query('INSERT INTO department_channel (id, name, department_id, created_by) VALUES ($1, $2, $3, $4)',
        [id, name, departmentId, user.id]);
      await client.query(`INSERT INTO department_channel_membership_change (channel_id, user_id, changed_by, subscribed)
        VALUES ($1, $2, $2, true)`, [id, user.id]);
      return { id };
    });
  }

  @Get(':id/members')
  async members(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const user = await currentUser(request);
    const id = numberId(rawId);
    await managedChannel(id, user.id);
    const { subscribers } = await zulip<{ subscribers: number[] }>(`streams/${id}/members`, await channelSteward());
    const { rows } = await db.query(`SELECT u.id, u.display_name, u.permission_director AS director FROM zulip_identity z
      JOIN app_user u ON u.id = z.user_id WHERE z.external_id = ANY($1::bigint[]) ORDER BY u.display_name`, [subscribers]);
    await currentUser(request);
    await managedChannel(id, user.id);
    return rows;
  }

  @Post(':id/members')
  async membership(@Req() request: IncomingMessage, @Param('id') rawId: string, @Body() input: unknown) {
    const actor = await currentUser(request);
    const id = numberId(rawId);
    const data = fields(input, ['userId', 'subscribed']);
    const userId = uuid(data.userId);
    if (typeof data.subscribed !== 'boolean') throw new BadRequestException('Укажите действие');
    const subscribed = data.subscribed;
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock_shared(840093)');
      const channel = await managedChannel(id, actor.id, client);
      await client.query('SELECT 1 FROM department_channel WHERE id = $1 FOR UPDATE', [id]);
      const { rows: [target] } = await client.query<{ external_id: string; permission_director: boolean }>(
        `SELECT z.external_id, u.permission_director FROM zulip_identity z JOIN app_user u ON u.id = z.user_id
         WHERE u.id = $1 AND NOT u.technician AND (NOT $2 OR u.active AND NOT z.revoke_pending AND z.credential <> '')
         FOR SHARE OF u`, [userId, subscribed]
      );
      if (!target) throw new NotFoundException('Учётная запись сотрудника недоступна');
      if (target.permission_director && !actor.permission_director) throw new ForbiddenException();
      const credential = await channelSteward();
      const { stream } = await zulip<{ stream: { name: string; invite_only: boolean; is_archived: boolean } }>(
        `streams/${id}`, credential
      );
      if (stream.name !== channel.name || !stream.invite_only || stream.is_archived) throw new NotFoundException('Канал недоступен');
      const body = new URLSearchParams({ subscriptions: JSON.stringify(subscribed ? [{ name: channel.name }] : [channel.name]),
        principals: JSON.stringify([Number(target.external_id)]) });
      // Zulip's permanent Notification Bot DMs otherwise preserve the private channel name after removal.
      body.set(subscribed ? 'send_new_subscription_messages' : 'send_messages_to_removed_subscribers', 'false');
      await currentUser(request, client);
      await zulip('users/me/subscriptions', credential, { method: subscribed ? 'POST' : 'DELETE', body });
      await client.query(`INSERT INTO department_channel_membership_change (channel_id, user_id, changed_by, subscribed)
        VALUES ($1, $2, $3, $4)`, [id, userId, actor.id, subscribed]);
      return { status: 'ok' };
    });
  }
}

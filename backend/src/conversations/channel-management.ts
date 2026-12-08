import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, NotFoundException,
  Param, Post, Req } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import type { PoolClient } from 'pg';
import { currentUser } from '../auth/session.js';
import { db, transaction } from '../db.js';
import { fields, numberId, text, uuid } from '../http.js';
import { channelSteward } from '../integrations/zulip/channel-steward.js';
import { individual, requireSubscription, subscriptions, zulip } from '../integrations/zulip/client.js';
import { canStartDirectContact } from '../staff/directory.js';
import { channelAvatar } from './channel-avatar.js';

const manageable = `FROM app_user actor JOIN department d ON actor.permission_director OR EXISTS (
  SELECT 1 FROM permission_delegation p WHERE p.user_id = actor.id AND p.department_id = d.id
    AND p.operation = 'department_channels' AND p.revoked_at IS NULL
) WHERE actor.id = $1 AND actor.active AND NOT actor.technician`;
const managedByActor = `(actor.permission_director OR
  (c.kind = 'group' AND c.created_by = actor.id) OR
  (c.kind = 'channel' AND EXISTS (
    SELECT 1 FROM permission_delegation p WHERE p.user_id = actor.id AND p.department_id = c.department_id
      AND p.operation = 'department_channels' AND p.revoked_at IS NULL
  )))`;
const actorChannels = 'FROM department_channel c JOIN app_user actor ON actor.id = $1 AND actor.active AND NOT actor.technician';
const channelFields = `c.id::integer, c.kind, c.name, c.department_id, c.created_by, c.avatar,
  c.history_for_new_members AS "historyForNewMembers"`;

const settingsFields = ['name', 'avatar', 'historyForNewMembers'];
type ChannelMetadata = { kind: 'channel' | 'group'; avatar: string | null; historyForNewMembers: boolean; canManage: boolean };
type ManagedChannel = Omit<ChannelMetadata, 'canManage'> & {
  id: number; name: string; department_id: string | null; created_by: string;
};
type Credential = Awaited<ReturnType<typeof individual>>;

export function topicName(value: unknown) {
  const name = text(value, 60).trim();
  if (!name || name.toLowerCase() === '(no topic)' || /[\r\n]/.test(name)) throw new BadRequestException('Укажите название темы');
  return name;
}

export async function channelMetadata(actorId: string, ids: number[]) {
  if (!ids.length) return new Map<number, ChannelMetadata>();
  const { rows } = await db.query<ChannelMetadata & { id: number }>(`SELECT c.id::integer, c.kind, c.avatar,
    c.history_for_new_members AS "historyForNewMembers", ${managedByActor} AS "canManage"
    ${actorChannels} WHERE c.id = ANY($2::bigint[])`, [actorId, ids]);
  return new Map(rows.map(({ id, ...metadata }) => [id, metadata]));
}

async function managedChannel(id: number, actor: string, client: PoolClient | typeof db = db) {
  const { rows: [channel] } = await client.query<ManagedChannel>(
    `SELECT ${channelFields} ${actorChannels}
     WHERE c.id = $2 AND ${managedByActor}${client === db ? '' : ' FOR UPDATE OF c'}`, [actor, id]
  );
  return channel;
}

function settings(data: Record<string, unknown>) {
  const name = data.name === undefined ? undefined : text(data.name, 60).trim();
  const avatar = channelAvatar(data.avatar);
  const historyForNewMembers = data.historyForNewMembers;
  if (historyForNewMembers !== undefined && typeof historyForNewMembers !== 'boolean') {
    throw new BadRequestException('Укажите доступ новых участников к истории');
  }
  return { name, avatar, historyForNewMembers };
}

async function checkedStream(id: number, credential: Credential, currentName: string, requestedName?: string) {
  const { stream } = await zulip<{ stream: { name: string; invite_only: boolean; is_archived: boolean } }>(`streams/${id}`, credential);
  if ((stream.name !== currentName && stream.name !== requestedName) || !stream.invite_only || stream.is_archived) {
    throw new NotFoundException('Чат недоступен');
  }
  return stream;
}

async function setSubscription(channel: string, externalId: number, subscribed: boolean, credential: Credential) {
  const body = new URLSearchParams({ subscriptions: JSON.stringify(subscribed ? [{ name: channel }] : [channel]),
    principals: JSON.stringify([externalId]) });
  // Notification Bot DMs otherwise preserve the private channel name after removal.
  body.set(subscribed ? 'send_new_subscription_messages' : 'send_messages_to_removed_subscribers', 'false');
  await zulip('users/me/subscriptions', credential, { method: subscribed ? 'POST' : 'DELETE', body });
}

async function recordMembership(client: PoolClient, id: number, members: string[], actor: string, subscribed: boolean) {
  await client.query(`INSERT INTO department_channel_membership_change (channel_id, user_id, changed_by, subscribed)
    SELECT $1, member_id, $3, $4 FROM unnest($2::uuid[]) AS selected(member_id)`, [id, members, actor, subscribed]);
}

@Controller('api/v1')
export class ChannelManagementController {
  @Get('channel-management')
  async list(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    const [departments, conversations] = await Promise.all([
      db.query(`SELECT d.id, d.name ${manageable} ORDER BY d.name`, [user.id]),
      db.query<ManagedChannel>(`SELECT ${channelFields} ${actorChannels} WHERE ${managedByActor} ORDER BY c.name`, [user.id])
    ]);
    return { director: user.permission_director, departments: departments.rows,
      channels: conversations.rows.filter(row => row.kind === 'channel'), groups: conversations.rows.filter(row => row.kind === 'group') };
  }

  @Post('channel-management')
  create(@Req() request: IncomingMessage, @Body() input: unknown) {
    return this.createChat(request, input, 'channel');
  }

  @Post('channel-management/groups')
  createGroup(@Req() request: IncomingMessage, @Body() input: unknown) {
    return this.createChat(request, input, 'group');
  }

  private async createChat(request: IncomingMessage, input: unknown, kind: ManagedChannel['kind']) {
    const data = fields(input, [...settingsFields, 'memberIds', ...(kind === 'channel' ? ['departmentId', 'firstTopic'] : [])]);
    const departmentId = kind === 'channel' ? uuid(data.departmentId) : null;
    const firstTopic = data.firstTopic === undefined ? undefined : topicName(data.firstTopic);
    const { avatar, historyForNewMembers = false } = settings(data);
    const name = text(data.name, 60).trim();
    if (data.memberIds !== undefined && (!Array.isArray(data.memberIds) || data.memberIds.length > 100)) {
      throw new BadRequestException('Укажите до 100 участников');
    }
    const selected = (data.memberIds ?? []) as unknown[];
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock_shared(840093)');
      const actor = await currentUser(request, client);
      if (actor.technician) throw new ForbiddenException();
      if (departmentId && !(await client.query(`SELECT 1 ${manageable} AND d.id = $2`, [actor.id, departmentId])).rowCount) {
        throw new ForbiddenException();
      }
      const memberIds = [...new Set(selected.map(uuid))].filter(id => id !== actor.id);
      for (const id of memberIds) {
        if (!await canStartDirectContact(actor.id, id, client)) throw new NotFoundException('Один из участников недоступен');
      }
      const { rows: members } = await client.query<{ id: string; external_id: string; permission_director: boolean }>(
        `SELECT u.id, z.external_id, u.permission_director FROM zulip_identity z JOIN app_user u ON u.id = z.user_id
         WHERE u.id = ANY($1::uuid[]) AND u.active AND NOT u.technician AND NOT z.revoke_pending AND z.credential <> '' FOR SHARE OF u`, [memberIds]
      );
      if (members.length !== memberIds.length) throw new NotFoundException('Один из участников недоступен');
      if (!actor.permission_director && members.some(member => member.permission_director)) throw new ForbiddenException();
      const { externalId: creator } = await individual(actor.id, client);
      const credential = await channelSteward();
      const stewardGroup = JSON.stringify({ direct_members: [credential.externalId], direct_subgroups: [] });
      const body = new URLSearchParams({ name, subscribers: JSON.stringify([creator, ...members.map(member => Number(member.external_id))]),
        announce: 'false', invite_only: 'true', history_public_to_subscribers: String(historyForNewMembers),
        can_add_subscribers_group: stewardGroup, can_remove_subscribers_group: stewardGroup, can_administer_channel_group: stewardGroup });
      if (kind === 'group') body.set('topics_policy', JSON.stringify('empty_topic_only'));
      // Serialize local create/rename operations for each upstream channel name.
      await client.query('SELECT pg_advisory_xact_lock(840094, hashtext(lower($1)))', [name]);
      await currentUser(request, client);
      const { id } = await zulip<{ id: number }>('channels/create', credential, { method: 'POST', body });
      await client.query(`INSERT INTO department_channel (id, name, department_id, created_by, kind, avatar, history_for_new_members)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, name, departmentId, actor.id, kind, avatar ?? null, historyForNewMembers]);
      await recordMembership(client, id, [actor.id, ...memberIds], actor.id, true);
      if (firstTopic) await client.query('INSERT INTO channel_topic_draft (channel_id, name) VALUES ($1, $2)', [id, firstTopic]);
      return { id };
    });
  }

  @Post('channel-management/:id/update')
  async update(@Req() request: IncomingMessage, @Param('id') rawId: string, @Body() input: unknown) {
    const id = numberId(rawId);
    const changes = settings(fields(input, settingsFields));
    if (Object.values(changes).every(value => value === undefined)) throw new BadRequestException('Укажите изменения');
    const failed = await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock_shared(840093)');
      const actor = await currentUser(request, client);
      const channel = await managedChannel(id, actor.id, client);
      if (!channel) throw new NotFoundException();
      const name = changes.name ?? channel.name;
      const rename = name !== channel.name;
      let failed: { error: unknown } | undefined;
      if (rename || changes.historyForNewMembers !== undefined) {
        if (rename) await client.query('SELECT pg_advisory_xact_lock(840094, hashtext(lower($1)))', [name]);
        const credential = await channelSteward();
        const stream = await checkedStream(id, credential, channel.name, name);
        const changeStream = (body: Record<string, string>) => zulip(`streams/${id}`, credential,
          { method: 'PATCH', body: new URLSearchParams(body) });
        await currentUser(request, client);
        // Zulip changes history before validating a rename when both are sent together.
        if (rename && name !== stream.name) await changeStream({ new_name: name });
        if (changes.historyForNewMembers !== undefined) {
          try {
            await currentUser(request, client);
            await changeStream({ history_public_to_subscribers: String(changes.historyForNewMembers) });
          } catch (error) { failed = { error }; }
        }
      }
      await client.query('UPDATE department_channel SET name = $2, avatar = $3, history_for_new_members = $4 WHERE id = $1',
        [id, name, failed || changes.avatar === undefined ? channel.avatar : changes.avatar,
          (failed ? undefined : changes.historyForNewMembers) ?? channel.historyForNewMembers]);
      return failed;
    });
    if (failed) throw failed.error;
    return { status: 'ok' };
  }

  @Get('channel-management/:id/members')
  members(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    return this.channelMembers(request, rawId);
  }

  @Get('channels/:id/members')
  async channelMembers(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const actor = await currentUser(request);
    const id = numberId(rawId);
    const management = await managedChannel(id, actor.id);
    const credential = management ? await channelSteward() : await individual(actor.id);
    if (!management) await requireSubscription(credential, id);
    const { subscribers } = await zulip<{ subscribers: number[] }>(`streams/${id}/members`, credential);
    const { rows } = await db.query(`SELECT u.id, u.display_name, u.permission_director AS director FROM zulip_identity z
      JOIN app_user u ON u.id = z.user_id WHERE z.external_id = ANY($1::bigint[]) AND u.active AND NOT u.technician
      ORDER BY u.display_name, u.id`, [subscribers]);
    await currentUser(request);
    if (management) {
      if (!await managedChannel(id, actor.id)) throw new NotFoundException();
    } else await requireSubscription(credential, id);
    return rows;
  }

  @Post('channel-management/:id/members')
  async membership(@Req() request: IncomingMessage, @Param('id') rawId: string, @Body() input: unknown) {
    const id = numberId(rawId);
    const data = fields(input, ['userId', 'subscribed']);
    const userId = uuid(data.userId);
    if (typeof data.subscribed !== 'boolean') throw new BadRequestException('Укажите действие');
    const subscribed = data.subscribed;
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock_shared(840093)');
      const actor = await currentUser(request, client);
      const channel = await managedChannel(id, actor.id, client);
      if (!channel) throw new NotFoundException();
      if (userId === actor.id && !subscribed) return this.leaveChat(request, client, id, actor);
      if (subscribed && !await canStartDirectContact(actor.id, userId, client)) {
        throw new NotFoundException('Учётная запись сотрудника недоступна');
      }
      const { rows: [target] } = await client.query<{ external_id: string; permission_director: boolean }>(
        `SELECT z.external_id, u.permission_director FROM zulip_identity z JOIN app_user u ON u.id = z.user_id
         WHERE u.id = $1 AND NOT u.technician AND (NOT $2 OR u.active AND NOT z.revoke_pending AND z.credential <> '')
         FOR SHARE OF u`, [userId, subscribed]
      );
      if (!target) throw new NotFoundException('Учётная запись сотрудника недоступна');
      if (!actor.permission_director && (target.permission_director ||
          (channel.kind === 'group' && channel.created_by === actor.id && actor.id === userId))) throw new ForbiddenException();
      const credential = await channelSteward();
      await checkedStream(id, credential, channel.name);
      await currentUser(request, client);
      await setSubscription(channel.name, Number(target.external_id), subscribed, credential);
      await recordMembership(client, id, [userId], actor.id, subscribed);
      return { status: 'ok' };
    });
  }

  @Post('channels/:id/leave')
  leave(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const id = numberId(rawId);
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock_shared(840093)');
      return this.leaveChat(request, client, id, await currentUser(request, client));
    });
  }

  private async leaveChat(request: IncomingMessage, client: PoolClient, id: number, actor: Awaited<ReturnType<typeof currentUser>>) {
    const own = await individual(actor.id, client);
    const subscription = (await subscriptions(own)).find(item => item.stream_id === id);
    if (!subscription) throw new NotFoundException();
    const { rows: [channel] } = await client.query<ManagedChannel>(
      `SELECT ${channelFields} FROM department_channel c WHERE c.id = $1 FOR UPDATE`, [id]);
    if (!channel) {
      await currentUser(request, client);
      await zulip('users/me/subscriptions', own, {method: 'DELETE', body: new URLSearchParams({subscriptions: JSON.stringify([subscription.name])})});
      return { status: 'ok' };
    }
    if (channel.kind === 'group' && channel.created_by === actor.id && !actor.permission_director &&
        !(await client.query(`SELECT 1 FROM app_user u JOIN zulip_identity z ON z.user_id = u.id
          WHERE u.active AND NOT u.technician AND u.permission_director AND NOT z.revoke_pending AND z.credential <> ''
          LIMIT 1`)).rowCount) {
      throw new ConflictException('Сначала необходимо подготовить директора, который сможет восстановить членство');
    }
    const credential = await channelSteward();
    await checkedStream(id, credential, channel.name);
    await currentUser(request, client);
    await setSubscription(channel.name, own.externalId, false, credential);
    await recordMembership(client, id, [actor.id], actor.id, false);
    return { status: 'ok' };
  }
}

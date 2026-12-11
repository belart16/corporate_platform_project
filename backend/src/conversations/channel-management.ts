import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, NotFoundException,
  Param, Post, Req } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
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
  (c.kind = 'group' AND c.parent_id IS NULL AND c.created_by = actor.id) OR
  ((c.kind = 'channel' OR c.parent_id IS NOT NULL) AND EXISTS (
    SELECT 1 FROM permission_delegation p WHERE p.user_id = actor.id AND p.department_id =
      COALESCE(c.department_id, (SELECT parent.department_id FROM department_channel parent WHERE parent.id = c.parent_id))
      AND p.operation = 'department_channels' AND p.revoked_at IS NULL
  )))`;
const actorChannels = 'FROM department_channel c JOIN app_user actor ON actor.id = $1 AND actor.active AND NOT actor.technician';
const channelFields = `c.id::integer, c.kind, c.name, c.department_id, c.created_by, c.avatar,
  c.history_for_new_members AS "historyForNewMembers", c.parent_id::integer AS "parentId",
  c.independent_topics AS "independentTopics", COALESCE(c.zulip_name, c.name) AS "upstreamName"`;

const settingsFields = ['name', 'avatar', 'historyForNewMembers'];
type ChannelMetadata = { kind: 'channel' | 'group'; avatar: string | null; historyForNewMembers: boolean; canManage: boolean;
  name: string; parentId: number | null; independentTopics: boolean; parentName?: string; parentAvatar?: string | null };
type ManagedChannel = Omit<ChannelMetadata, 'canManage'> & {
  id: number; department_id: string | null; created_by: string; upstreamName: string;
};
type Credential = Awaited<ReturnType<typeof channelSteward>>;

export function topicName(value: unknown) {
  const name = text(value, 60).trim();
  if (!name || name.toLowerCase() === '(no topic)' || /[\r\n]/.test(name)) throw new BadRequestException('Укажите название темы');
  return name;
}

export async function channelMetadata(actorId: string, ids: number[]) {
  if (!ids.length) return new Map<number, ChannelMetadata>();
  const { rows } = await db.query<ChannelMetadata & { id: number }>(`SELECT c.id::integer, c.kind, c.name,
    COALESCE(parent.avatar, c.avatar) AS avatar, c.parent_id::integer AS "parentId", parent.name AS "parentName",
    parent.avatar AS "parentAvatar", c.independent_topics AS "independentTopics",
    c.history_for_new_members AS "historyForNewMembers", ${managedByActor} AS "canManage"
    ${actorChannels} LEFT JOIN department_channel parent ON parent.id = c.parent_id WHERE c.id = ANY($2::bigint[])`, [actorId, ids]);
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

async function setSubscriptions(channels: string[], externalId: number, subscribed: boolean, credential: Credential) {
  if (!channels.length) return [];
  const body = new URLSearchParams({ subscriptions: JSON.stringify(subscribed ? channels.map(name => ({ name })) : channels),
    principals: JSON.stringify([externalId]) });
  // Notification Bot DMs otherwise preserve the private channel name after removal.
  body.set(subscribed ? 'send_new_subscription_messages' : 'send_messages_to_removed_subscribers', 'false');
  const result = await zulip<{ subscribed?: Record<string, string[]> }>('users/me/subscriptions', credential,
    { method: subscribed ? 'POST' : 'DELETE', body });
  return subscribed ? result.subscribed?.[externalId] ?? [] : channels;
}

async function recordMembership(client: PoolClient, id: number, members: string[], actor: string, subscribed: boolean, creation?: string) {
  if (creation) {
    const { rows } = await client.query<{ id: string; at: Date }>(`INSERT INTO department_channel_membership_change
      (channel_id, user_id, changed_by, subscribed, creation_notice)
      SELECT $1, member_id, $3, $4, CASE WHEN member_id = $3 THEN $5 END FROM unnest($2::uuid[]) AS selected(member_id)
      RETURNING id::text, changed_at AS at`, [id, members, actor, subscribed, creation]);
    return rows[0]?.at;
  }
  await client.query(`INSERT INTO department_channel_membership_change (channel_id, user_id, changed_by, subscribed)
    SELECT $1, member_id, $3, $4 FROM unnest($2::uuid[]) AS selected(member_id)`, [id, members, actor, subscribed]);
}

async function createPrivateTopic(client: PoolClient, parent: ManagedChannel, name: string, actor: string, credential: Credential,
  first = false) {
  const { rows: [existing] } = await client.query<{ id: number; name: string }>(
    'SELECT id::integer, name FROM department_channel WHERE parent_id = $1 AND lower(name) = lower($2)', [parent.id, name]);
  if (existing) return existing;
  const { subscribers } = await zulip<{ subscribers: number[] }>(`streams/${parent.id}/members`, credential);
  const upstreamName = `Тема ${randomUUID()}`;
  const stewardGroup = JSON.stringify({ direct_members: [credential.externalId], direct_subgroups: [] });
  const body = new URLSearchParams({ name: upstreamName, subscribers: JSON.stringify(subscribers.filter(id => id !== credential.externalId)),
    announce: 'false', invite_only: 'true', history_public_to_subscribers: String(parent.historyForNewMembers),
    topics_policy: JSON.stringify('empty_topic_only'), can_add_subscribers_group: stewardGroup, can_remove_subscribers_group: stewardGroup,
    can_administer_channel_group: stewardGroup });
  const { id } = await zulip<{ id: number }>('channels/create', credential, { method: 'POST', body });
  await client.query(`INSERT INTO department_channel (id, name, created_by, kind, history_for_new_members, parent_id, zulip_name)
    VALUES ($1, $2, $3, 'group', $4, $5, $6)`, [id, name, actor, parent.historyForNewMembers, parent.id, upstreamName]);
  const { rows } = await client.query<{ user_id: string }>('SELECT user_id FROM zulip_identity WHERE external_id = ANY($1::bigint[])', [subscribers]);
  await recordMembership(client, id, rows.map(row => row.user_id), actor, true,
    `создал(а) ${first ? `канал «${parent.name}»` : `чат «${name}»`}`);
  return { id, name };
}

export async function createIndependentTopic(request: IncomingMessage, id: number, name: string) {
  return transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock_shared(840093)');
    const actor = await currentUser(request, client);
    const parent = await managedChannel(id, actor.id, client);
    if (!parent?.independentTopics) throw new NotFoundException();
    return createPrivateTopic(client, parent, name, actor.id, await channelSteward());
  });
}

export async function independentTopics(id: number) {
  const { rows: [channel] } = await db.query<{ independent_topics: boolean }>(
    'SELECT independent_topics FROM department_channel WHERE id = $1', [id]);
  return channel?.independent_topics ?? false;
}

export async function availableTopics(id: number, subscribed: number[]) {
  const { rows } = await db.query<{ id: number; name: string }>(`SELECT id::integer, name FROM department_channel
    WHERE parent_id = $1 AND id = ANY($2::bigint[]) ORDER BY id`, [id, subscribed]);
  return rows;
}

export async function resolveChannelTopic(id: number, topic: string | undefined, credential: Credential) {
  if (!await independentTopics(id)) return { id, topic };
  const subscribed = (await subscriptions(credential)).map(item => item.stream_id);
  const selected = (await availableTopics(id, subscribed)).find(item => item.name.toLowerCase() === topic?.toLowerCase());
  if (!selected) throw new NotFoundException();
  return { id: selected.id, topic: '' };
}

export async function invitationNotices(roomIds: number[], userId: string, onlyMine = false) {
  if (!roomIds.length) return [];
  const { rows } = await db.query<{ id: string; channelId: number; at: Date; text: string }>(`SELECT event.id::text,
      event.channel_id::integer AS "channelId", event.changed_at AS at,
      actor.display_name || ' ' || COALESCE(event.creation_notice, 'добавил(а) ' || member.display_name) AS text
    FROM department_channel_membership_change event JOIN department_channel room ON room.id = event.channel_id
    JOIN app_user actor ON actor.id = event.changed_by JOIN app_user member ON member.id = event.user_id
    WHERE event.channel_id = ANY($1::bigint[]) AND event.subscribed AND (event.user_id <> event.changed_by OR event.creation_notice IS NOT NULL)
      AND (NOT $3 OR event.user_id = $2)
      AND (room.history_for_new_members OR event.changed_at >= COALESCE((SELECT max(joined.changed_at)
        FROM department_channel_membership_change joined WHERE joined.channel_id = room.id AND joined.user_id = $2 AND joined.subscribed),
        'infinity'::timestamptz))
    ORDER BY event.id DESC LIMIT 100`, [roomIds, userId, onlyMine]);
  return rows;
}

async function updateMembership(client: PoolClient, channel: ManagedChannel, userId: string, externalId: number, actorId: string,
  subscribed: boolean, credential: Credential, verify: () => Promise<unknown>) {
  const upstreamName = channel.upstreamName ?? channel.name;
  await checkedStream(channel.id, credential, upstreamName);
  if (channel.parentId) {
    await client.query('SELECT id FROM department_channel WHERE id = $1 FOR UPDATE', [channel.parentId]);
    const { subscribers } = await zulip<{ subscribers: number[] }>(`streams/${channel.parentId}/members`, credential);
    if (subscribed) {
      await client.query('INSERT INTO channel_topic_direct_grant (topic_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [channel.id, userId]);
    } else {
      await client.query('DELETE FROM channel_topic_direct_grant WHERE topic_id = $1 AND user_id = $2', [channel.id, userId]);
      if (subscribers.includes(externalId)) return;
    }
  }
  const children = channel.independentTopics ? (await client.query<{ id: number; name: string }>(
    `SELECT child.id::integer, child.zulip_name AS name FROM department_channel child WHERE child.parent_id = $1 AND
      ($3 OR NOT EXISTS (SELECT 1 FROM channel_topic_direct_grant grant_row WHERE grant_row.topic_id = child.id AND grant_row.user_id = $2))`,
    [channel.id, userId, subscribed])).rows : [];
  const targets = [{ id: channel.id, name: upstreamName }, ...children];
  await verify();
  const changed = await setSubscriptions(targets.map(target => target.name), externalId, subscribed, credential);
  for (const target of targets) {
    if (changed.includes(target.name)) await recordMembership(client, target.id, [userId], actorId, subscribed);
  }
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
    const data = fields(input, [...settingsFields, 'memberIds', ...(kind === 'channel' ? ['departmentId', 'firstTopic', 'topicAccess'] : [])]);
    const departmentId = kind === 'channel' ? uuid(data.departmentId) : null;
    const firstTopic = data.firstTopic === undefined ? undefined : topicName(data.firstTopic);
    const independentTopics = data.topicAccess === 'independent';
    if (data.topicAccess !== undefined && (!independentTopics || !firstTopic)) throw new BadRequestException('Укажите первую тему');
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
      if (kind === 'group' || independentTopics) body.set('topics_policy', JSON.stringify('empty_topic_only'));
      if (independentTopics) body.set('can_send_message_group', stewardGroup);
      // Serialize local create/rename operations for each upstream channel name.
      await client.query('SELECT pg_advisory_xact_lock(840094, hashtext(lower($1)))', [name]);
      await currentUser(request, client);
      const { id } = await zulip<{ id: number }>('channels/create', credential, { method: 'POST', body });
      await client.query(`INSERT INTO department_channel (id, name, department_id, created_by, kind, avatar, history_for_new_members)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, name, departmentId, actor.id, kind, avatar ?? null, historyForNewMembers]);
      const createdAt = await recordMembership(client, id, [actor.id, ...memberIds], actor.id, true,
        `создал(а) ${kind === 'group' ? 'группу' : 'канал'} «${name}»`);
      if (independentTopics && firstTopic) {
        await client.query('UPDATE department_channel SET independent_topics = true WHERE id = $1', [id]);
        const parent = await managedChannel(id, actor.id, client);
        if (!parent) throw new NotFoundException();
        const topic = await createPrivateTopic(client, parent, firstTopic, actor.id, credential, true);
        return { id, topicId: topic.id, createdAt, creator: actor.display_name };
      }
      if (firstTopic) await client.query('INSERT INTO channel_topic_draft (channel_id, name) VALUES ($1, $2)', [id, firstTopic]);
      return createdAt ? { id, createdAt, creator: actor.display_name } : { id };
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
      if (channel.parentId && changes.avatar !== undefined) throw new BadRequestException('Аватар задан каналом');
      const name = changes.name ?? channel.name;
      const rename = name !== channel.name;
      let failed: { error: unknown } | undefined;
      if (rename && channel.parentId) {
        await client.query('SELECT id FROM department_channel WHERE id = $1 FOR UPDATE', [channel.parentId]);
        const duplicate = await client.query('SELECT 1 FROM department_channel WHERE parent_id = $1 AND lower(name) = lower($2) AND id <> $3',
          [channel.parentId, name, id]);
        if (duplicate.rowCount) throw new ConflictException('Тема с таким названием уже есть');
      }
      if ((rename && !channel.parentId) || changes.historyForNewMembers !== undefined) {
        if (rename && !channel.parentId) await client.query('SELECT pg_advisory_xact_lock(840094, hashtext(lower($1)))', [name]);
        const credential = await channelSteward();
        const stream = await checkedStream(id, credential, channel.upstreamName ?? channel.name, channel.parentId ? undefined : name);
        const changeStream = (body: Record<string, string>) => zulip(`streams/${id}`, credential,
          { method: 'PATCH', body: new URLSearchParams(body) });
        await currentUser(request, client);
        // Zulip changes history before validating a rename when both are sent together.
        if (rename && !channel.parentId && name !== stream.name) await changeStream({ new_name: name });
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
    const inherited = management?.parentId ? (await zulip<{ subscribers: number[] }>(
      `streams/${management.parentId}/members`, credential)).subscribers : undefined;
    const { rows } = await db.query(`SELECT u.id, u.display_name, u.permission_director AS director FROM zulip_identity z
      JOIN app_user u ON u.id = z.user_id WHERE z.external_id = ANY($1::bigint[]) AND u.active AND NOT u.technician
      ORDER BY u.display_name, u.id`, [subscribers]);
    await currentUser(request);
    if (management) {
      if (!await managedChannel(id, actor.id)) throw new NotFoundException();
    } else await requireSubscription(credential, id);
    if (!inherited) return rows;
    const { rows: grants } = await db.query<{ user_id: string }>('SELECT user_id FROM channel_topic_direct_grant WHERE topic_id = $1', [id]);
    const { rows: channelMembers } = await db.query<{ user_id: string }>(
      'SELECT user_id FROM zulip_identity WHERE external_id = ANY($1::bigint[])', [inherited]);
    const directIds = new Set(grants.map(row => row.user_id));
    const inheritedIds = new Set(channelMembers.map(row => row.user_id));
    return rows.map(row => ({ ...row, direct: directIds.has(row.id), inherited: inheritedIds.has(row.id) }));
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
      await currentUser(request, client);
      await updateMembership(client, channel, userId, Number(target.external_id), actor.id, subscribed, credential,
        () => currentUser(request, client));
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
    if (channel.kind === 'group' && !channel.parentId && channel.created_by === actor.id && !actor.permission_director &&
        !(await client.query(`SELECT 1 FROM app_user u JOIN zulip_identity z ON z.user_id = u.id
          WHERE u.active AND NOT u.technician AND u.permission_director AND NOT z.revoke_pending AND z.credential <> ''
          LIMIT 1`)).rowCount) {
      throw new ConflictException('Сначала необходимо подготовить директора, который сможет восстановить членство');
    }
    const credential = await channelSteward();
    await currentUser(request, client);
    await updateMembership(client, channel, actor.id, own.externalId, actor.id, false, credential, () => currentUser(request, client));
    return { status: 'ok' };
  }
}

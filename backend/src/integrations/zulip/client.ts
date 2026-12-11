import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import { unseal, seal } from '../../auth/crypto.js';
import { db, transaction } from '../../db.js';
import { chatTransferTimeout, fetchUpstream, safeAttachmentName } from '../../http.js';

type Credential = { email: string; key: string; platformUserId?: string };
type PersonalCredential = Credential & { externalId: number };
type Reaction = { emoji_code: string; reaction_type: string; user_id: number };
export type Message = { id: number; sender_full_name: string; sender_id: number; content: string; subject: string;
  timestamp?: number; flags?: string[]; reactions?: Reaction[]; stream_id?: number;
  display_recipient?: string | { id: number; full_name: string }[] };
const reactionNames = { '1f44d': 'thumbs_up', '2764': 'heart', '1f44c': 'ok', '1f525': 'fire', '2705': 'check',
  '1f60a': 'blush', '1f609': 'wink', '1f62d': 'sob', '1f605': 'sweat_smile', '1f979': 'face_holding_back_tears', '1f607': 'innocent' } as const;
type ReactionCode = keyof typeof reactionNames;
type Subscription = { stream_id: number; name: string; invite_only: boolean; first_message_id?: number | null };
const origin = () => {
  if (!process.env.ZULIP_ORIGIN) throw new ServiceUnavailableException('Zulip не настроен');
  return process.env.ZULIP_ORIGIN;
};

export class ZulipRateLimitException extends ServiceUnavailableException {
  constructor() { super('Zulip временно ограничил частоту запросов. Повторите попытку.'); }
}

export async function zulip<T>(path: string, credential?: Credential, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (credential) {
    headers.set('Authorization', 'Basic ' + Buffer.from(credential.email + ':' + credential.key).toString('base64'));
  }
  for (let attempt = 0; ; attempt++) {
    const response = await fetchUpstream(origin(), '/api/v1/' + path, { ...init, headers });
    if (response.status === 401 || response.status === 403 || response.status === 404) throw new NotFoundException();
    if (response.status >= 500) throw new ServiceUnavailableException('Zulip временно недоступен');
    const result = await response.json() as T & { code?: string; 'retry-after'?: number };
    if (response.status === 429 && result.code === 'RATE_LIMIT_HIT') {
      const wait = result['retry-after'] ?? Number(response.headers.get('Retry-After') ?? 1);
      if (attempt === 5 || !Number.isFinite(wait) || wait < 0 || wait > 2) throw new ZulipRateLimitException();
      await delay(wait * 1000 + 50 + Math.random() * 150, undefined, { signal: init.signal ?? undefined });
      continue;
    }
    if (!response.ok && result.code !== 'BAD_EVENT_QUEUE_ID') throw new BadRequestException('Zulip отклонил запрос');
    return result;
  }
}

export async function individual(userId: string, sql: typeof db | PoolClient = db) {
  const { rows: [row] } = await sql.query<{ email: string; credential: string; external_id: string }>(
    "SELECT email, credential, external_id FROM zulip_identity WHERE user_id = $1 AND NOT revoke_pending AND credential <> ''", [userId]
  );
  if (!row) throw new NotFoundException('Учётная запись Zulip недоступна');
  return { email: row.email, key: unseal(row.credential, userId), externalId: Number(row.external_id), platformUserId: userId };
}

export async function keyFor(email: string, password: string): Promise<Credential> {
  const response = await zulip<{ email: string; api_key: string }>('fetch_api_key', undefined, {
    method: 'POST', body: new URLSearchParams({ username: email, password })
  });
  if (!response.email || !response.api_key) throw new Error('Zulip не вернул персональный ключ');
  return { email: response.email, key: response.api_key };
}

export function provisioner(): Credential {
  const email = process.env.ZULIP_PROVISION_EMAIL;
  const key = process.env.ZULIP_PROVISION_KEY;
  if (!email || !key) throw new ServiceUnavailableException('Служебная учётная запись Zulip не настроена');
  return { email, key };
}

export function zulipUserPassword(email: string): string {
  const key = process.env.PLATFORM_KEY;
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw new Error('PLATFORM_KEY не настроен.');
  return 'Aa9' + createHmac('sha256', key).update('zulip:' + email).digest('hex');
}

type UpstreamUser = { user_id: number; delivery_email: string | null; email: string; is_active: boolean };
const matchesEmail = (user: UpstreamUser, email: string) => (user.delivery_email || user.email).toLowerCase() === email;

export async function provision(userId: string, email: string, name: string, password: string, admin: Credential) {
  let created: number | undefined;
  let identity: Credential;
  try {
    // A previous attempt can have created this identity before a lost response.
    identity = await keyFor(email, password);
  } catch (error) {
    if (!(error instanceof NotFoundException || error instanceof BadRequestException)) throw error;
    ({ user_id: created } = await zulip<{ user_id: number }>('users', admin, {
      method: 'POST', body: new URLSearchParams({ email, full_name: name, password })
    }));
    identity = await keyFor(email, password);
  }
  const own = await zulip<UpstreamUser>('users/me', identity);
  if (!matchesEmail(own, email) || !own.is_active ||
      (created !== undefined && own.user_id !== created)) throw new Error('Личность Zulip не совпала');
  const credential = seal(identity.key, userId);
  await transaction(async client => {
    // Share the account lock with deactivation so a late link cannot miss revocation.
    const { rows: [account] } = await client.query<{ active: boolean }>(
      'SELECT active FROM app_user WHERE id = $1 FOR UPDATE', [userId]
    );
    if (!account) throw new Error('Пользователь платформы не найден');
    await client.query(
      `INSERT INTO zulip_identity (user_id, external_id, email, credential, revoke_pending)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (user_id) DO NOTHING`,
      [userId, own.user_id, identity.email, credential, !account.active]
    );
    if (!account.active) {
      await client.query('INSERT INTO staff_chat_job (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
    }
  });
  return own.user_id;
}

export async function queue(credential: Credential) {
  return zulip<{ queue_id: string; last_event_id: number }>('register', credential, {
    method: 'POST', body: new URLSearchParams({
      event_types: '["message","subscription","update_message_flags","reaction"]', fetch_event_types: '[]',
      apply_markdown: 'false', allow_empty_topic_name: 'true'
    })
  });
}

export async function subscriptions(credential: Credential) {
  return (await zulip<{ subscriptions: Subscription[] }>('users/me/subscriptions', credential)).subscriptions;
}

export async function requireSubscription(credential: Credential, id: number) {
  if (!(await subscriptions(credential)).some(channel => channel.stream_id === id)) throw new NotFoundException();
}

async function directClearances(credential: Credential) {
  if (!credential.platformUserId) return new Map<string, number>();
  const { rows } = await db.query<{ conversation_key: string; through_message_id: string }>(
    'SELECT conversation_key, through_message_id FROM chat_direct_cleared WHERE user_id = $1', [credential.platformUserId]);
  return new Map(rows.map(row => [row.conversation_key, Number(row.through_message_id)]));
}

function directVisible(message: Message, cutoffs: Map<string, number>) {
  if (!cutoffs.size) return true;
  const members = directMembers(message);
  return !members || message.id > (cutoffs.get(members.map(member => member.id).join(',')) ?? 0);
}

export async function subscribedMessages(credential: Credential, messages: Message[]) {
  const [cutoffs, channels] = await Promise.all([
    messages.some(message => message.stream_id === undefined) ? directClearances(credential) : new Map<string, number>(),
    messages.some(message => message.stream_id !== undefined) ? subscriptions(credential) : []
  ]);
  const ids = new Set(channels.map(channel => channel.stream_id));
  return messages.filter(message => message.stream_id === undefined ? directVisible(message, cutoffs) : ids.has(message.stream_id));
}

type HistoryQuery = { search?: string; recipients?: number[]; channel?: { id: number; topic?: string };
  before?: number; around?: number; after?: number; unread?: boolean; starred?: boolean };

function messageRange(anchor: number | 'newest', before: number, after: number, includeAnchor = false) {
  return new URLSearchParams({ anchor: String(anchor), num_before: String(before), num_after: String(after),
    include_anchor: String(includeAnchor), apply_markdown: 'false', allow_empty_topic_name: 'true' });
}

async function messagesById(credential: Credential, ids: number[]) {
  const params = new URLSearchParams({ message_ids: JSON.stringify(ids), apply_markdown: 'false', allow_empty_topic_name: 'true' });
  return (await zulip<{ messages: Message[] }>('messages?' + params, credential)).messages;
}

export async function chatUnread(credential: Credential & { externalId: number }) {
  const params = messageRange('newest', 2_500, 0);
  params.set('narrow', JSON.stringify([{ operator: 'is', operand: 'unread' },
    { operator: 'sender', operand: credential.externalId, negated: true }]));
  const direct: Record<string, number> = {};
  const channels = new Map<number, Map<string, { name: string; count: number }>>();
  const cutoffs = await directClearances(credential);
  for (;;) {
    const { messages, found_oldest } = await zulip<{ messages: Message[]; found_oldest: boolean }>('messages?' + params, credential);
    for (const message of messages) {
      if (message.sender_id === credential.externalId) continue;
      if (message.stream_id === undefined) {
        if (!directVisible(message, cutoffs)) continue;
        const members = directMembers(message);
        if (!members?.some(member => member.id === credential.externalId)) continue;
        const key = members.map(member => member.id).join(',');
        direct[key] = (direct[key] ?? 0) + 1;
        continue;
      }
      const topics = channels.get(message.stream_id) ?? new Map();
      const key = message.subject.toLowerCase();
      const topic = topics.get(key) ?? { name: message.subject, count: 0 };
      topic.count++;
      topics.set(key, topic);
      channels.set(message.stream_id, topics);
    }
    if (found_oldest || !messages.length) break;
    const anchor = messages[0].id;
    if (params.get('anchor') !== 'newest' && anchor >= Number(params.get('anchor'))) {
      throw new ServiceUnavailableException('Не удалось дочитать непрочитанные сообщения Zulip');
    }
    params.set('anchor', String(anchor));
  }
  const allowed = await subscriptions(credential);
  return { direct, channels: allowed.flatMap(({ stream_id: id }) => {
    const topics = channels.get(id);
    return topics ? [{ id, topics: [...topics.values()] }] : [];
  }) };
}

export async function recentChats(credential: Credential & { externalId: number }) {
  const [available, registry] = await Promise.all([
    subscriptions(credential),
    zulip<{ queue_id?: string | null; recent_private_conversations: { max_message_id: number }[] }>('register', credential, {
      method: 'POST', body: new URLSearchParams({ event_types: '[]', fetch_event_types: '["recent_private_conversations"]' })
    })
  ]);
  if (registry.queue_id) {
    await zulip('events?' + new URLSearchParams({ queue_id: registry.queue_id }), credential,
      { method: 'DELETE', signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
  }
  const messages: Message[] = [];
  const ids = registry.recent_private_conversations.map(item => item.max_message_id).filter(id => id > 0);
  for (let offset = 0; offset < ids.length; offset += 200) {
    const latest = await messagesById(credential, ids.slice(offset, offset + 200));
    messages.push(...latest.filter(message => message.stream_id === undefined &&
      directMembers(message)?.some(member => member.id === credential.externalId)));
  }
  const activeChannels = available.filter(channel => channel.first_message_id !== null);
  if (!activeChannels.length) return (await subscribedMessages(credential, messages)).map(message => messageView(message, credential.externalId));
  const channelHistory = messageRange('newest', 500, 0);
  channelHistory.set('narrow', JSON.stringify([{ operator: 'is', operand: 'dm', negated: true }]));
  const page = await zulip<{ messages: Message[] }>('messages?' + channelHistory, credential);
  const newestByChannel = new Map<number, Message>();
  for (const message of page.messages) {
    if (message.stream_id !== undefined) newestByChannel.set(message.stream_id, message);
  }
  const remaining = activeChannels.filter(({ stream_id: id }) => !newestByChannel.has(id));
  messages.push(...newestByChannel.values());
  // Resolve only channels absent from personal history, for example quiet channels with older shared history.
  for (let offset = 0; offset < remaining.length; offset += 4) {
    const batch = await Promise.all(remaining.slice(offset, offset + 4).map(async ({ stream_id: id }) => {
      const params = messageRange('newest', 1, 0);
      params.set('narrow', JSON.stringify([{ operator: 'channel', operand: id }]));
      const result = await zulip<{ messages: Message[] }>('messages?' + params, credential);
      return result.messages.filter(message => message.stream_id === id);
    }));
    messages.push(...batch.flat());
  }
  return (await subscribedMessages(credential, messages)).map(message => messageView(message, credential.externalId));
}

export async function addReadFlag(credential: Credential, ids: number[]) {
  await zulip('messages/flags', credential, { method: 'POST',
    body: new URLSearchParams({ messages: JSON.stringify(ids), op: 'add', flag: 'read' }) });
}

export async function readChatMessages(credential: Credential & { externalId: number }, ids: number[], verifySession: () => Promise<unknown>) {
  const messages = await subscribedMessages(credential, await messagesById(credential, ids));
  const visible = new Set(messages.filter(message => message.stream_id !== undefined ||
    directMembers(message)?.some(member => member.id === credential.externalId)).map(message => message.id));
  if (ids.some(id => !visible.has(id))) throw new NotFoundException();
  await verifySession();
  await addReadFlag(credential, ids);
}

export async function history(credential: Credential, { search, recipients, channel, before, around, after, unread, starred }: HistoryQuery = {}) {
  const params = around !== undefined ? messageRange(around, 49, 50, true)
    : after !== undefined ? messageRange(after, 0, 100) : messageRange(before ?? 'newest', 100, 0);
  const narrow = [];
  if (search) narrow.push({ operator: 'search', operand: search });
  if (recipients) narrow.push({ operator: 'dm', operand: recipients });
  if (channel) narrow.push({ operator: 'channel', operand: channel.id });
  if (channel?.topic !== undefined) narrow.push({ operator: 'topic', operand: channel.topic });
  if (unread) narrow.push({ operator: 'is', operand: 'unread' });
  if (starred) narrow.push({ operator: 'is', operand: 'starred' });
  if (narrow.length) params.set('narrow', JSON.stringify(narrow));
  for (;;) {
    const { messages, found_oldest, found_newest } = await zulip<{ messages: Message[]; found_oldest: boolean; found_newest: boolean }>(
      'messages?' + params, credential);
    if (channel) {
      await requireSubscription(credential, channel.id);
      return messages.filter(message => message.stream_id === channel.id);
    }
    const visible = await subscribedMessages(credential, messages);
    if (visible.length || !messages.length || (after === undefined ? found_oldest : found_newest) || around !== undefined ||
        (recipients && after === undefined)) return visible;
    params.set('anchor', String(after === undefined ? messages[0].id : messages.at(-1)!.id));
  }
}

export async function recoveryPage(credential: Credential, cursor: number, signal: AbortSignal) {
  const { messages, found_newest } = await zulip<{ messages: Message[]; found_newest: boolean }>(
    'messages?' + messageRange(cursor, 0, 100), credential, { signal: AbortSignal.any([signal, AbortSignal.timeout(75_000)]) }
  );
  return { messages, foundNewest: found_newest };
}

export async function revokeZulip(externalId: string) {
  const admin = provisioner();
  const { user } = await zulip<{ user: UpstreamUser }>('users/' + externalId, admin);
  if (user.is_active) await zulip('users/' + externalId, admin, { method: 'DELETE' });
}

export async function revokeUnlinkedZulip(email: string) {
  const admin = provisioner();
  const { members } = await zulip<{ members: UpstreamUser[] }>('users?client_gravatar=false', admin);
  const remote = members.find(member => matchesEmail(member, email));
  if (!remote?.is_active) return;
  const identity = await keyFor(email, zulipUserPassword(email));
  const own = await zulip<UpstreamUser>('users/me', identity);
  if (own.user_id !== remote.user_id || !matchesEmail(own, email)) throw new Error('Личность Zulip не совпала');
  await zulip('users/' + own.user_id, admin, { method: 'DELETE' });
}

async function getMessage(messageId: number, credential: Credential) {
  try {
    const { message } = await zulip<{ message: Message }>(`messages/${messageId}?apply_markdown=false&allow_empty_topic_name=true`, credential);
    return message;
  } catch (error) {
    if (error instanceof BadRequestException) throw new NotFoundException();
    throw error;
  }
}

export async function visibleMessage(messageId: number, credential: Credential) {
  const message = await getMessage(messageId, credential);
  if (message.stream_id !== undefined) await requireSubscription(credential, message.stream_id);
  else if (!directVisible(message, await directClearances(credential))) throw new NotFoundException();
  return message;
}

export async function clearDirectChat(id: number, credential: PersonalCredential & { platformUserId: string }, verify: () => Promise<unknown>) {
  const message = await getMessage(id, credential);
  const members = directMembers(message);
  if (message.stream_id !== undefined || !members || members.length > 2 || !members.some(member => member.id === credential.externalId)) {
    throw new NotFoundException();
  }
  const key = members.map(member => member.id).join(',');
  await verify();
  const { rows: [saved] } = await db.query<{ through_message_id: string }>(`INSERT INTO chat_direct_cleared (user_id, conversation_key, through_message_id)
    VALUES ($1, $2, $3) ON CONFLICT (user_id, conversation_key) DO UPDATE
    SET through_message_id = GREATEST(chat_direct_cleared.through_message_id, EXCLUDED.through_message_id) RETURNING through_message_id`,
    [credential.platformUserId, key, message.id]);
  return { conversation: key, through: Number(saved.through_message_id) };
}

export async function fileFor(messageId: number, index: number, credential: Credential) {
  const message = await visibleMessage(messageId, credential);
  const file = fileLinks(message.content)[index - 1];
  if (!file) throw new NotFoundException();
  const { path, filename } = file;
  const { url } = await zulip<{ url: string }>(path.slice(1), credential);
  const temporary = new URL(url, origin());
  if (temporary.origin !== origin() || !temporary.pathname.startsWith('/user_uploads/temporary/')) {
    throw new NotFoundException();
  }
  const response = await fetchUpstream(temporary.origin, temporary.pathname + temporary.search, {
    signal: AbortSignal.timeout(chatTransferTimeout)
  });
  if (!response.ok) throw new NotFoundException();
  return { response, filename, authorize: async () => {
    const current = await visibleMessage(messageId, credential);
    if (fileLinks(current.content)[index - 1]?.path !== path) throw new NotFoundException();
  } };
}

const uploadPath = /\/user_uploads\/\d+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_%.~-]+/;
const fileLink = new RegExp(String.raw`(?:!?\[([^\[\]\r\n]*)\]|\])\((${uploadPath.source})\)`, 'g');
const validUploadPath = new RegExp(`^${uploadPath.source}$`);

export async function uploadChatFile(credential: Credential, { filename, file }: { filename: string; file: Blob }) {
  // Zulip 13.3 does not grant message recipients access to links with URL-encoded Unicode paths.
  const storageName = 'attachment' + filename.slice(filename.lastIndexOf('.')).toLowerCase();
  const response = await zulip<{ url: string }>('tus', credential, {
    method: 'POST', body: file, signal: AbortSignal.timeout(chatTransferTimeout), headers: {
      'Content-Type': 'application/offset+octet-stream', 'Tus-Resumable': '1.0.0', 'Upload-Length': String(file.size),
      'Upload-Metadata': `filename ${Buffer.from(storageName).toString('base64')},filetype ${Buffer.from(file.type).toString('base64')}`
    }
  });
  if (typeof response.url !== 'string' || !validUploadPath.test(response.url)) {
    throw new ServiceUnavailableException('Zulip вернул недоступную ссылку на вложение');
  }
  return `[${filename}](${response.url})`;
}

function fileLinks(content: string) {
  return [...content.matchAll(fileLink)].map(([, label, path]) => ({ path,
    filename: safeAttachmentName(label || '') || 'Вложение' }));
}

function activityView(message: Message, viewerId?: number) {
  const counts = new Map<string, { code: string; count: number; selected: boolean }>();
  for (const reaction of message.reactions ?? []) {
    if (reaction.reaction_type !== 'unicode_emoji' || !Object.hasOwn(reactionNames, reaction.emoji_code)) continue;
    const bucket = counts.get(reaction.emoji_code) ?? { code: reaction.emoji_code, count: 0, selected: false };
    bucket.count++;
    bucket.selected ||= reaction.user_id === viewerId;
    counts.set(reaction.emoji_code, bucket);
  }
  return { id: message.id, starred: message.flags?.includes('starred') ?? false, reactions: [...counts.values()] };
}

export async function getMessageActivity(credential: PersonalCredential, ids: number[]) {
  if (!ids.length) return [];
  const messages = await subscribedMessages(credential, await messagesById(credential, ids));
  return messages.filter(message => message.stream_id !== undefined ||
    directMembers(message)?.some(member => member.id === credential.externalId))
    .map(message => activityView(message, credential.externalId));
}

export async function setMessageActivity(credential: PersonalCredential, id: number, selection: unknown, selected: boolean,
  verifySession: () => Promise<unknown>) {
  if (selection !== 'starred' && (typeof selection !== 'string' || !Object.hasOwn(reactionNames, selection))) {
    throw new BadRequestException('Недоступная реакция');
  }
  async function current() {
    const message = await visibleMessage(id, credential);
    if (message.stream_id === undefined && !directMembers(message)?.some(member => member.id === credential.externalId)) {
      throw new NotFoundException();
    }
    await verifySession();
    return activityView(message, credential.externalId);
  }
  const isSelected = (state: Awaited<ReturnType<typeof current>>) => selection === 'starred' ? state.starred :
    state.reactions.some(reaction => reaction.code === selection && reaction.selected);
  const before = await current();
  if (isSelected(before) === selected) return before;
  if (selection === 'starred') {
    await zulip('messages/flags', credential, { method: 'POST',
      body: new URLSearchParams({ messages: JSON.stringify([id]), op: selected ? 'add' : 'remove', flag: 'starred' }) });
  } else {
    const code = selection as ReactionCode;
    const params = new URLSearchParams({ emoji_name: reactionNames[code], emoji_code: code, reaction_type: 'unicode_emoji' });
    const path = `messages/${id}/reactions`;
    try {
      await zulip(selected ? path : `${path}?${params}`, credential,
        selected ? { method: 'POST', body: params } : { method: 'DELETE' });
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      const state = await current();
      if (isSelected(state) === selected) return state;
      throw error;
    }
  }
  return current();
}

export function messageView(message: Message, viewerId?: number) {
  const members = directMembers(message);
  const files = fileLinks(message.content);
  return {
    ...activityView(message, viewerId), sender_id: message.sender_id, sender: message.sender_full_name,
    is_own: viewerId !== undefined && message.sender_id === viewerId,
    timestamp: typeof message.timestamp === 'number' && Number.isSafeInteger(message.timestamp) ? message.timestamp : null,
    channel_id: message.stream_id ?? null,
    topic: message.subject, unread: message.flags?.includes('read') === false,
    content: message.content.replace(fileLink, '').replace(/\/user_uploads\/[^\s)]+/g, 'вложение'),
    files: files.map((_, index) => index + 1), file_names: files.map(file => file.filename),
    conversation: members ? { key: members.map(member => member.id).join(','),
      participants: members.map(member => member.full_name),
      other_participants: members.filter(member => member.id !== viewerId).map(member => member.full_name) } : null
  };
}

function directMembers(message: Message) {
  if (!Array.isArray(message.display_recipient)) return null;
  const members = new Map(message.display_recipient.map(member => [member.id, member]));
  members.set(message.sender_id, { id: message.sender_id, full_name: message.sender_full_name });
  return [...members.values()].sort((a, b) => a.id - b.id);
}

export async function directRecipients(messageId: number, credential: Credential & { externalId: number }) {
  const members = directMembers(await visibleMessage(messageId, credential));
  if (!members?.some(member => member.id === credential.externalId)) throw new NotFoundException();
  const others = members.filter(member => member.id !== credential.externalId).map(member => member.id);
  return others.length ? others : [credential.externalId];
}

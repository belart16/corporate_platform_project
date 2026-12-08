import assert from 'node:assert/strict';
import test from 'node:test';
import { seal } from '../dist/auth/crypto.js';
import { channelAvatar } from '../dist/conversations/channel-avatar.js';
import { ChannelManagementController } from '../dist/conversations/channel-management.js';
import { db } from '../dist/db.js';

const actor = '5149b98b-47dc-4a14-9aae-baf89433a370';
const member = 'af42b877-7e73-4c48-b201-dd5b7f692993';
const site = 'http://localhost:15173';
const request = method => ({ method, headers: { origin: site, cookie: 'e00_session=' + 'a'.repeat(64) } });

function fixture(t, { managed = false, subscriber = false, directorAvailable = true, renameConflict = false } = {}) {
  process.env.PUBLIC_ORIGIN = site;
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  process.env.PLATFORM_KEY = '2'.repeat(64);
  const session = { id: actor, technician: false, permission_director: false };
  const creation = [];
  const calls = [];
  const channel = { kind: 'group', name: 'Проект', id: 77, created_by: actor, avatar: null, historyForNewMembers: false };
  const execute = async (sql, values) => {
    if (sql.includes('FROM app_session')) return { rows: [session] };
    if (sql.includes('FROM zulip_identity WHERE')) {
      return { rows: [{ email: 'person-a@example.test', credential: seal('test', actor), external_id: '10' }] };
    }
    if (sql.includes('FROM zulip_identity z JOIN app_user')) {
      if (values[0] === actor) return { rows: [{ id: actor, external_id: '10', permission_director: false }] };
      return { rows: [{ id: member, external_id: '11', permission_director: false }] };
    }
    if (sql.includes('AND u.permission_director AND NOT z.revoke_pending')) return { rowCount: Number(directorAvailable) };
    if (sql.includes('app_user') && !sql.includes('department_channel')) return { rows: [{ id: member }], rowCount: 1 };
    if (sql.includes('INSERT INTO department_channel ')) { creation.push(values); return { rowCount: 1 }; }
    if (sql.includes('FROM department_channel')) return { rows: managed ? [channel] : [] };
    return { rows: [], rowCount: 1 };
  };
  t.mock.method(db, 'query', execute);
  t.mock.method(db, 'connect', async () => ({ query: execute, release() {} }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: options.method, body: options.body });
    if (path.endsWith('/fetch_api_key')) return Response.json({ email: 'channel-steward@example.test', api_key: 'test' });
    if (path.endsWith('/users/me')) return Response.json({ user_id: 50, role: 400, is_active: true });
    if (path.endsWith('/channels/create')) return Response.json({ id: 77 });
    if (path.endsWith('/streams/77')) {
      if (renameConflict && options.body?.has('new_name')) return Response.json({ result: 'error' }, { status: 400 });
      return Response.json({ stream: { name: channel.name, invite_only: true, is_archived: false } });
    }
    if (path.endsWith('/subscriptions')) {
      if (options.method === 'DELETE') subscriber = false;
      return Response.json({ subscriptions: subscriber ? [{ stream_id: 77, name: channel.name }] : [] });
    }
    throw new Error('Неожиданный запрос ' + path);
  });
  return { calls, creation };
}

test('named groups create one private empty-topic channel and subscribe the selected staff', async t => {
  const { calls, creation } = fixture(t);
  const controller = new ChannelManagementController();
  assert.deepEqual(await controller.createGroup(request('POST'), { name: 'Проект', avatar: 'teal', memberIds: [member] }), { id: 77 });
  const body = calls.find(call => call.path.endsWith('/channels/create')).body;
  assert.equal(body.get('invite_only'), 'true');
  assert.equal(body.get('history_public_to_subscribers'), 'false');
  assert.equal(JSON.parse(body.get('topics_policy')), 'empty_topic_only');
  assert.deepEqual(JSON.parse(body.get('subscribers')), [10, 11]);
  assert.match(JSON.stringify(creation), /"group"/);
  assert.equal(calls.some(call => call.path.endsWith('/subscriptions')), false);
});

test('a nonmember without management rights cannot list members or change the chat', async t => {
  const { calls } = fixture(t);
  const controller = new ChannelManagementController();
  await assert.rejects(() => controller.members(request('GET'), '77'), { status: 404 });
  await assert.rejects(() => controller.update(request('POST'), '77', { name: 'Новое имя' }), { status: 404 });
  assert.equal(calls.some(call => call.path.includes('/streams/77')), false);
});

test('a creator can leave while retaining management, and cannot restore their own membership', async t => {
  const { calls } = fixture(t, { managed: true, subscriber: true });
  const controller = new ChannelManagementController();
  assert.deepEqual(await controller.leave(request('POST'), '77'), { status: 'ok' });
  const deletion = calls.find(call => call.method === 'DELETE');
  assert.deepEqual(JSON.parse(deletion.body.get('principals')), [10]);
  assert.equal(deletion.body.get('send_messages_to_removed_subscribers'), 'false');
  await assert.rejects(() => controller.membership(request('POST'), '77', { userId: actor, subscribed: true }), { status: 403 });
  assert.deepEqual(await controller.update(request('POST'), '77', { name: 'Новое имя', historyForNewMembers: true }), { status: 'ok' });
  const [rename, history] = calls.filter(call => call.method === 'PATCH');
  assert.deepEqual(Object.fromEntries(rename.body), { new_name: 'Новое имя' });
  assert.deepEqual(Object.fromEntries(history.body), { history_public_to_subscribers: 'true' });
});

test('a rejected rename cannot expose prior group history', async t => {
  const { calls } = fixture(t, { managed: true, renameConflict: true });
  const controller = new ChannelManagementController();
  await assert.rejects(() => controller.update(request('POST'), '77', { name: 'Занятое имя', historyForNewMembers: true }), { status: 400 });
  assert.equal(calls.some(call => call.body?.has('history_public_to_subscribers')), false);
});

test('a creator cannot leave while there is no prepared director', async t => {
  const { calls } = fixture(t, { managed: true, subscriber: true, directorAvailable: false });
  const controller = new ChannelManagementController();
  await assert.rejects(() => controller.leave(request('POST'), '77'), { status: 409 });
  assert.equal(calls.some(call => call.method === 'DELETE'), false);
});

test('avatar settings reject URLs before calling Zulip', async t => {
  const { calls } = fixture(t);
  const controller = new ChannelManagementController();
  await assert.rejects(() => controller.createGroup(request('POST'), { name: 'Проект', avatar: 'https://example.test/avatar.svg' }), { status: 400 });
  assert.deepEqual(calls, []);
});

test('avatar settings accept a small raster and reject excessive dimensions', () => {
  const encoded = '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==';
  const prefix = 'data:image/jpeg;base64,';
  assert.equal(channelAvatar(prefix + encoded), prefix + encoded);
  const oversized = Buffer.from(encoded, 'base64');
  const frame = oversized.indexOf(Buffer.from([0xff, 0xc0]));
  oversized.writeUInt16BE(129, frame + 5);
  assert.throws(() => channelAvatar(prefix + oversized.toString('base64')), { status: 400 });
  assert.throws(() => channelAvatar(prefix + Buffer.from('<svg></svg>').toString('base64')), { status: 400 });
});

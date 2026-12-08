import assert from 'node:assert/strict';
import test from 'node:test';
import { chatUnread, readChatMessages, recentChats, zulip } from '../dist/integrations/zulip/client.js';

const viewer = { email: 'person-a@example.test', key: 'synthetic', externalId: 10 };
const member = id => ({ id, full_name: 'Участник ' + id });
const dm = (id, sender, members) => ({ id, sender_id: sender, sender_full_name: member(sender).full_name,
  display_recipient: members.map(member), subject: '', content: 'Синтетическое', flags: [] });
const stream = (id, sender, channel, topic) => ({ ...dm(id, sender, []), display_recipient: 'Канал', stream_id: channel, subject: topic });

test('Zulip rate limiting retries only confirmed short rejections, never an ambiguous failure', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    if (attempts === 1) return Response.json({ code: 'RATE_LIMIT_HIT', 'retry-after': 0.001 }, { status: 429 });
    if (attempts === 2) return Response.json({ id: 21 });
    if (attempts === 3) return Response.json({ code: 'RATE_LIMIT_HIT', 'retry-after': 30 }, { status: 429 });
    return Response.json({}, { status: 500 });
  });
  assert.deepEqual(await zulip('messages', viewer, { method: 'POST' }), { id: 21 });
  await assert.rejects(zulip('messages', viewer, { method: 'POST' }), { name: 'ZulipRateLimitException', status: 503 });
  await assert.rejects(zulip('messages', viewer, { method: 'POST' }), { status: 503 });
  assert.equal(attempts, 4);
});

test('unread counts traverse all pages and filter own messages and revoked channels', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  const anchors = [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/subscriptions')) return Response.json({ subscriptions: [{ stream_id: 8 }] });
    const anchor = url.searchParams.get('anchor');
    anchors.push(anchor);
    assert.equal(url.searchParams.get('include_anchor'), 'false');
    assert.deepEqual(JSON.parse(url.searchParams.get('narrow')), [
      { operator: 'is', operand: 'unread' }, { operator: 'sender', operand: viewer.externalId, negated: true }
    ]);
    return Response.json(anchor === 'newest'
      ? { found_oldest: false, messages: [dm(20, 11, [10, 11]), dm(21, 10, [10, 11]), stream(22, 11, 8, 'График'), stream(23, 11, 9, 'Закрыто')] }
      : { found_oldest: true, messages: [dm(1, 11, [10, 11]), dm(2, 12, [10, 11, 12]), stream(3, 11, 8, 'график')] });
  });
  assert.deepEqual(await chatUnread(viewer), {
    direct: { '10,11': 2, '10,11,12': 1 }, channels: [{id: 8, topics: [{name: 'График', count: 2}]}]
  });
  assert.deepEqual(anchors, ['newest', '20']);
});

test('visibility of the entire read batch is checked before modifying any flags', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/subscriptions')) return Response.json({ subscriptions: [{ stream_id: 8 }] });
    if (url.pathname.endsWith('/flags')) {
      writes.push(JSON.parse(init.body.get('messages')));
      assert.equal(init.body.get('flag'), 'read');
      return Response.json({});
    }
    const messages = [dm(1, 11, [10, 11]), stream(2, 12, 8, 'План'), stream(3, 11, 9, 'Закрыто')];
    return Response.json({ messages: messages.filter(message => JSON.parse(url.searchParams.get('message_ids')).includes(message.id)) });
  });
  const recheck = async () => {};
  await assert.rejects(readChatMessages(viewer, [1, 3], recheck), {status: 404});
  await assert.rejects(readChatMessages(viewer, [1, 4], recheck), {status: 404});
  assert.deepEqual(writes, []);
  await readChatMessages(viewer, [1, 2], recheck);
  assert.deepEqual(writes, [[1, 2]]);
});

test('recent list projects only current DM membership and channel subscriptions', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  let subscriptionChecks = 0;
  let deleted = false;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/register')) {
      assert.equal(init.body.get('fetch_event_types'), '["recent_private_conversations"]');
      return Response.json({ queue_id: 'summary', recent_private_conversations: [
        { max_message_id: 14, user_ids: [11] }, { max_message_id: 15, user_ids: [12] }
      ] });
    }
    if (url.pathname.endsWith('/events')) {
      deleted = true;
      return Response.json({});
    }
    if (url.pathname.endsWith('/subscriptions')) return Response.json({ subscriptions: ++subscriptionChecks === 1
      ? [{ stream_id: 8 }, { stream_id: 9 }, { stream_id: 10, first_message_id: null }] : [{ stream_id: 8 }] });
    if (url.searchParams.has('message_ids')) {
      return Response.json({ messages: [dm(14, 11, [10, 11]), dm(15, 12, [11, 12])] });
    }
    const [{ operator, operand }] = JSON.parse(url.searchParams.get('narrow'));
    if (operator === 'is') return Response.json({ messages: [stream(27, 12, 8, 'Архив'), stream(28, 12, 8, 'План')] });
    assert.equal(operand, 9);
    assert.notEqual(operand, 10);
    return Response.json({ messages: [stream(operand + 20, 12, operand, 'План')] });
  });
  assert.deepEqual((await recentChats(viewer)).map(message => message.id), [14, 28]);
  assert.equal(deleted, true);
});

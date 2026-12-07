import assert from 'node:assert/strict';
import test from 'node:test';
import { history, visibleMessage } from '../dist/integrations/zulip/client.js';

test('history and message details require a current channel subscription', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  const member = { email: 'person-b@example.test', key: 'test' };
  const message = { id: 21, stream_id: 7, type: 'stream', content: 'Материалы' };
  let subscribed = true;
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname;
    if (path.endsWith('/subscriptions')) {
      return Response.json({ subscriptions: subscribed ? [{ stream_id: 7, name: 'Отдел' }] : [] });
    }
    if (path.endsWith('/messages/21')) return Response.json({ message });
    assert.ok(path.endsWith('/messages'));
    return Response.json({ messages: [message, { id: 22, type: 'private', content: 'Личное' }] });
  });

  assert.equal((await visibleMessage(21, member)).id, 21);
  assert.deepEqual((await history(member, { search: 'Материалы' })).map(item => item.id), [21, 22]);
  subscribed = false;
  await assert.rejects(visibleMessage(21, member), { status: 404 });
  assert.deepEqual((await history(member, { search: 'Материалы' })).map(item => item.id), [22]);
});

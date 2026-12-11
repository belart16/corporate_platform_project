import assert from 'node:assert/strict';
import test from 'node:test';
import { getMessageActivity, history, setMessageActivity } from '../dist/integrations/zulip/client.js';

const credential = { email: 'person-a@example.test', key: 'synthetic', externalId: 5 };
const reaction = { reaction_type: 'unicode_emoji', emoji_code: '1f44d', emoji_name: 'thumbs_up', user_id: 8 };

test('message activity is personal where appropriate, repeatable and subject to current membership', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  const message = { id: 21, stream_id: 7, content: 'Договор', flags: [], reactions: [reaction] };
  const foreign = { id: 22, sender_id: 9, display_recipient: [{ id: 8 }] };
  let subscribed = true;
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = new URL(url);
    const path = request.pathname;
    const method = init.method ?? 'GET';
    if (path.endsWith('/subscriptions')) return Response.json({ subscriptions: subscribed ? [{ stream_id: 7 }] : [] });
    if (path.endsWith('/messages/21')) return Response.json({ message });
    if (path.endsWith('/messages/21/reactions')) {
      writes++;
      const params = method === 'POST' ? init.body : request.searchParams;
      assert.equal(params.get('emoji_code'), '1f44d');
      assert.equal(params.get('reaction_type'), 'unicode_emoji');
      message.reactions = method === 'POST' ? [reaction, { ...reaction, user_id: 5 }] : [reaction];
      return Response.json({});
    }
    if (path.endsWith('/messages/flags')) {
      writes++;
      assert.equal(init.body.get('flag'), 'starred');
      message.flags = init.body.get('op') === 'add' ? ['starred'] : [];
      return Response.json({});
    }
    assert.ok(path.endsWith('/messages'));
    if (request.searchParams.has('message_ids')) return Response.json({ messages: [message, foreign] });
    assert.deepEqual(JSON.parse(request.searchParams.get('narrow')), [
      { operator: 'search', operand: 'Договор' }, { operator: 'is', operand: 'starred' }
    ]);
    return Response.json({ messages: [message], found_oldest: true });
  });
  let verified = 0;
  const verify = async () => { verified++; };
  const result = () => getMessageActivity(credential, [21, 22]);
  assert.deepEqual(await result(), [{ id: 21, starred: false, reactions: [{ code: '1f44d', count: 1, selected: false }] }]);
  const change = (selection, selected) => setMessageActivity(credential, 21, selection, selected, verify);
  await change('1f44d', true);
  assert.deepEqual((await change('1f44d', true)).reactions, [{ code: '1f44d', count: 2, selected: true }]);
  assert.equal(writes, 1);
  await change('1f44d', false);
  assert.equal((await change('starred', true)).starred, true);
  assert.equal((await history(credential, { search: 'Договор', starred: true })).length, 1);
  subscribed = false;
  assert.deepEqual(await result(), []);
  await assert.rejects(change('starred', false), { status: 404 });
  assert.equal((await history(credential, { search: 'Договор', starred: true })).length, 0);
  assert.equal(writes, 3);
  assert.ok(verified >= writes);
});

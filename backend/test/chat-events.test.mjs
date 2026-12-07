import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { seal } from '../dist/auth/crypto.js';
import { chatEvents } from '../dist/conversations/events.js';
import { db } from '../dist/db.js';

test('expired Zulip queue is replaced; history and live events do not repeat or bypass subscriptions', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  process.env.PLATFORM_KEY = 'ab'.repeat(32);
  const person = '61dcf7f4-b6eb-409c-a401-101610a7c772';
  const email = 'person-b@example.test';
  t.mock.method(db, 'query', async sql => sql.includes('FROM zulip_identity')
    ? { rows: [{ email, credential: seal('test', person), external_id: '10' }] }
    : { rows: [{ id: person }] });

  const request = { method: 'GET', headers: { cookie: 'e00_session=' + '1'.repeat(64), 'last-event-id': '100' } };
  const response = Object.assign(new EventEmitter(), {
    headersSent: false, frames: [],
    writeHead(status) { assert.equal(status, 200); this.headersSent = true; },
    write(frame) { this.frames.push(frame); return true; },
    end() { this.emit('close'); }
  });
  const message = (id, fields = {}) => ({ id, sender_id: 10, sender_full_name: 'Тест', content: 'Синтетическое', subject: '', ...fields });
  const anchors = [];
  const polls = [];
  const removed = [];
  let registered = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input);
    const params = url.searchParams;
    if (url.pathname.endsWith('/register')) {
      return Response.json({ queue_id: String(++registered), last_event_id: 0 });
    }
    if (url.pathname.endsWith('/subscriptions')) return Response.json({ subscriptions: [] });
    if (url.pathname.endsWith('/messages')) {
      const after = Number(params.get('anchor'));
      anchors.push(after);
      assert.equal(params.get('include_anchor'), 'false');
      return Response.json({ found_newest: after !== 100, messages: after === 100 ? [message(101), message(102)]
        : after === 102 ? [message(103)] : [message(106, { stream_id: 4 }), message(107)] });
    }
    assert.ok(url.pathname.endsWith('/events'));
    const queue = params.get('queue_id');
    if (init.method === 'DELETE') {
      removed.push(queue);
      return Response.json({});
    }
    const last = Number(params.get('last_event_id'));
    polls.push([queue, last]);
    if (queue === '1') return Response.json({ code: 'BAD_EVENT_QUEUE_ID' }, { status: 400 });
    if (last === 0) return Response.json({ events: [
      { id: 1, type: 'message', message: message(107) },
      { id: 2, type: 'message', flags: [], message: message(108) }
    ] });
    response.emit('close');
    assert.ok(init.signal.aborted);
    return Response.json({ events: [] });
  });

  // The replacement reads the next history page from the last delivered message.
  await chatEvents(request, response);
  assert.deepEqual(anchors, [100, 102, 103]);
  assert.deepEqual(polls, [['1', 0], ['2', 0], ['2', 2]]);
  assert.deepEqual(removed, ['2']);
  const frames = response.frames.join('');
  assert.deepEqual([...frames.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])), [101, 102, 103, 107, 108]);
  assert.match(frames, /event: channels-changed/);
  assert.match(frames, /"unread":true/);
});

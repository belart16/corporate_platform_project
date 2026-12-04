import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import type { IncomingMessage } from 'node:http';
import { db } from './db.js';
import { history, individual, queue, zulip, type Message } from './integrations/zulip/client.js';
import { zammad, zammadRequest, type Article } from './integrations/zammad/client.js';
import { MailController } from './mail/controller.js';

const passwords = JSON.parse(await text(process.stdin)) as {
  director: string; tech: string; temporary: string; restrictedTicket: number; missedTicket: number;
};
const app = 'http://app:3000';
const origin = process.env.PUBLIC_ORIGIN!;

async function login(email: string, password: string) {
  const response = await fetch(app + '/api/v1/auth/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  assert.equal(response.status, 201);
  return response.headers.getSetCookie()[0].split(';')[0];
}

async function chatQueue() {
  const { rows } = await db.query<{ id: string; external_id: string; email: string }>(
    `SELECT u.id, z.external_id, u.email FROM app_user u JOIN zulip_identity z ON z.user_id = u.id
     WHERE u.email IN ('person-a@example.test', 'person-b@example.test', 'person-c@example.test') ORDER BY u.email`
  );
  assert.equal(rows.length, 3);
  const [a, b, c] = await Promise.all(rows.map(row => individual(row.id)));
  const initial = await queue(b);
  const query = new URLSearchParams({ queue_id: initial.queue_id, last_event_id: String(initial.last_event_id) });
  const getEvent = zulip<{ events: { message?: Message }[] }>('events?' + query, b);
  await delay(350);
  const marker = 'contract-' + randomUUID();
  const { id } = await zulip<{ id: number }>('messages', a, {
    method: 'POST', body: new URLSearchParams({ type: 'direct', to: '[' + rows[1].external_id + ']', content: marker })
  });
  const received = await getEvent;
  assert.ok(received.events.some(event => event.message?.id === id && event.message.content === marker));
  const deleteQueue = new URLSearchParams({ queue_id: initial.queue_id });
  await zulip('events?' + deleteQueue, b, { method: 'DELETE' });
  const expired = await zulip<{ code: string }>('events?' + query, b);
  assert.equal(expired.code, 'BAD_EVENT_QUEUE_ID');
  const replacement = await queue(b);
  assert.notEqual(replacement.queue_id, initial.queue_id);
  assert.equal((await history(b)).filter(message => message.id === id).length, 1);
  assert.ok(!(await history(c)).some(message => message.id === id));
  await zulip('events?' + new URLSearchParams({ queue_id: replacement.queue_id }), b, { method: 'DELETE' });
  console.log(`PASS T-004: long poll, BAD_EVENT_QUEUE_ID, новая очередь, доступная история; message=${id}`);
}

async function revoke() {
  const { rows: [person] } = await db.query<{ id: string; active: boolean }>(
    "SELECT id, active FROM app_user WHERE email = 'lifecycle@example.test'"
  );
  if (!person.active) {
    console.log('T-002: временный пользователь уже отключён; первичный отзыв требует свежего стенда.');
    return;
  }
  const tech = await login('technician@example.test', passwords.tech);
  const own = await login('lifecycle@example.test', passwords.temporary);
  const oldKey = await individual(person.id);
  assert.equal((await fetch(app + '/api/v1/me', { headers: { Cookie: own } })).status, 200);
  const path = '/api/v1/users/' + person.id + '/deactivate';
  assert.equal((await fetch(app + path, { method: 'POST', headers: { Origin: origin, Cookie: own } })).status, 403);
  assert.equal((await fetch(app + path, { method: 'POST', headers: { Origin: origin, Cookie: tech } })).status, 201);
  assert.equal((await fetch(app + '/api/v1/me', { headers: { Cookie: own } })).status, 401);
  for (let attempt = 0; attempt < 15; attempt++) {
    const active = await zulip('users/me', oldKey).then(() => true).catch(error => {
      if (error.getStatus?.() === 404) return false;
      throw error;
    });
    if (!active) {
      console.log('PASS T-002: сессия отозвана, прежний ключ Zulip отклонён.');
      return;
    }
    await delay(1000);
  }
  assert.fail('Ключ отключённого пользователя остался действительным');
}

async function replay() {
  const { rows: [letter] } = await db.query<{ ticket_id: string; article_id: string }>(
    'SELECT ticket_id, article_id FROM mail_article ORDER BY article_id LIMIT 1'
  );
  const delivery = 'test-' + randomUUID();
  assert.equal((await zammadRequest('tickets/' + letter.ticket_id)).status, 200);
  const restricted = await zammadRequest('tickets/' + passwords.restrictedTicket);
  assert.ok([403, 404].includes(restricted.status), 'Агент Zammad должен получить отказ вне своих групп');
  console.log(`PASS T-005: группа без допуска, ticket=${passwords.restrictedTicket}, HTTP ${restricted.status}`);
  const secret = process.env.ZAMMAD_WEBHOOK_SECRET!;
  const body = JSON.stringify({ ticket: { id: Number(letter.ticket_id) } });
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  const send = (sign: string) => fetch(app + '/internal/zammad/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Zammad-Delivery': delivery, 'X-Hub-Signature-256': sign }, body
  });
  assert.equal((await send('wrong')).status, 403);
  assert.equal((await send(signature)).status, 201);
  assert.equal((await send(signature)).status, 201);
  const actual = await db.query('SELECT delivery_id FROM mail_event WHERE delivery_id = $1', [delivery]);
  assert.equal(actual.rowCount, 1);
  const article = await db.query('SELECT id FROM mail_article WHERE article_id = $1', [letter.article_id]);
  assert.equal(article.rowCount, 1);
  console.log(`PASS T-008: отклонение неверной подписи, повтор доставки, ticket=${letter.ticket_id} article=${letter.article_id}`);
}

async function reconcile() {
  for (let attempt = 0; attempt < 30; attempt++) {
    const { rows } = await db.query(
      'SELECT a.article_id, m.address FROM mail_article a JOIN mailbox m USING (group_id) WHERE a.ticket_id = $1',
      [passwords.missedTicket]
    );
    if (rows.length === 1) {
      assert.equal(rows[0].address, 'marketing@example.test');
      const event = await db.query('SELECT delivery_id FROM mail_event WHERE ticket_id = $1', [passwords.missedTicket]);
      assert.equal(event.rowCount, 0);
      console.log(`PASS T-008: сверка восстановила пропущенное письмо ticket=${passwords.missedTicket} article=${rows[0].article_id}`);
      return;
    }
    await delay(1000);
  }
  assert.fail('Периодическая сверка не восстановила письмо без webhook');
}

async function uncertainReply() {
  const { rows: [source] } = await db.query<{ id: string; ticket_id: string }>(
    'SELECT id, ticket_id FROM mail_article ORDER BY article_id LIMIT 1'
  );
  const cookie = await login('person-a@example.test', passwords.director);
  const request = { method: 'POST', headers: { origin, cookie } } as IncomingMessage;
  const key = randomUUID();
  const body = 'E00 simulated lost response ' + key;
  const payload = { sourceId: source.id, body, confirmed: true };
  const controller = new MailController();
  const network = globalThis.fetch;
  let submissions = 0;
  globalThis.fetch = async (input, init) => {
    const response = await network(input, init);
    if (input === process.env.ZAMMAD_ORIGIN + '/api/v1/ticket_articles' && init?.method === 'POST') {
      submissions++;
      assert.equal(response.status, 201);
      throw new TypeError('Fixture dropped the successful HTTP response');
    }
    return response;
  };
  try {
    const unknown = await controller.reply(request, payload, key);
    assert.equal(unknown.status, 'verify_delivery');
    assert.deepEqual(await controller.reply(request, payload, key), unknown);
  } finally {
    globalThis.fetch = network;
  }
  assert.equal(submissions, 1);
  const articles = await zammad<Article[]>('ticket_articles/by_ticket/' + source.ticket_id);
  assert.equal(articles.filter(article => article.sender === 'Agent' && article.body.includes(body)).length, 1);
  console.log('PASS T-008: после имитации потери успешного ответа Zammad повтор не отправил второе письмо.');
}

try {
  await chatQueue();
  await replay();
  await reconcile();
  await uncertainReply();
  await revoke();
} finally {
  await db.end();
}

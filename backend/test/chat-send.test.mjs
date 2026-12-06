import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../dist/db.js';
import { sendMessage } from '../dist/conversations/send.js';

test('message retry does not resubmit when Zulip has not confirmed the first attempt', async t => {
  process.env.ZULIP_ORIGIN = 'http://zulip.example.test';
  let reservation;
  t.mock.method(db, 'query', async (sql, values) => {
    if (sql.startsWith('INSERT INTO chat_send')) {
      if (reservation) return { rowCount: 0 };
      reservation = { request_hash: values[2], message_id: null };
      return { rowCount: 1 };
    }
    assert.match(sql, /^SELECT request_hash, message_id/);
    return { rows: [reservation] };
  });
  const upstream = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Синтетический разрыв'); });
  const send = () => sendMessage('61dcf7f4-b6eb-409c-a401-101610a7c772', { email: 'person-a@example.test', key: 'test' },
    [10, 11], 'Синтетическое сообщение', '66ef7631-8630-4d24-9aa4-b341dd18ca00');

  await assert.rejects(send(), { message: 'Отправка ещё не подтверждена. Проверьте историю беседы.' });
  await assert.rejects(send(), { message: 'Отправка ещё не подтверждена. Проверьте историю беседы.' });
  assert.equal(upstream.mock.callCount(), 1);
});

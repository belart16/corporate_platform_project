import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { zulip } from '../integrations/zulip/client.js';

export async function sendDirect(userId: string, credential: { email: string; key: string },
  recipientIds: number[], content: string, key?: string) {
  const send = () => zulip<{ id: number }>('messages', credential, {
    method: 'POST', body: new URLSearchParams({ type: 'direct', to: JSON.stringify(recipientIds), content })
  });
  if (!key) return { id: (await send()).id };

  const digest = createHash('sha256').update(JSON.stringify([recipientIds, content])).digest('hex');
  const reserved = await db.query(`INSERT INTO chat_send (user_id, request_key, request_hash) VALUES ($1, $2, $3)
    ON CONFLICT DO NOTHING`, [userId, key, digest]);
  if (!reserved.rowCount) {
    const { rows: [prior] } = await db.query<{ request_hash: string; message_id: string | null }>(
      'SELECT request_hash, message_id FROM chat_send WHERE user_id = $1 AND request_key = $2', [userId, key]
    );
    if (prior && prior.request_hash !== digest) throw new ConflictException('Ключ уже использован для другого сообщения');
    if (prior?.message_id) return { id: Number(prior.message_id) };
    throw new ConflictException('Отправка ещё не подтверждена. Проверьте историю беседы.');
  }
  let id: number;
  try {
    ({ id } = await send());
  } catch (error) {
    if (error instanceof BadRequestException || error instanceof NotFoundException) {
      await db.query('DELETE FROM chat_send WHERE user_id = $1 AND request_key = $2', [userId, key]);
      throw error;
    }
    throw new ConflictException('Отправка ещё не подтверждена. Проверьте историю беседы.');
  }
  await db.query('UPDATE chat_send SET message_id = $3 WHERE user_id = $1 AND request_key = $2', [userId, key, id]);
  return { id };
}

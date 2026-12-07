import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { uploadChatFile, zulip } from '../integrations/zulip/client.js';
import type { ChatAttachment } from './attachment.js';

export async function sendMessage(userId: string, credential: { email: string; key: string },
  target: number[] | { channelId: number; topic: string }, content: string, key?: string,
  upload?: { attachments: ChatAttachment[]; authorize: () => Promise<unknown> }) {
  const destination: Record<string, string> = Array.isArray(target) ? { type: 'direct', to: JSON.stringify(target) }
    : { type: 'channel', to: String(target.channelId), topic: target.topic };
  const send = async () => {
    const parts = [content];
    if (upload) {
      for (const attachment of upload.attachments) parts.push(await uploadChatFile(credential, attachment));
      await upload.authorize();
    }
    const body = new URLSearchParams({ ...destination, content: parts.filter(Boolean).join('\n\n') });
    return zulip<{ id: number }>('messages', credential, { method: 'POST', body });
  };
  if (!key) return { id: (await send()).id };

  const hash = createHash('sha256').update(JSON.stringify([target, content]));
  if (upload?.attachments.length === 1) {
    const [file] = upload.attachments;
    // Keep retries of single-file sends from the previous build compatible.
    hash.update(JSON.stringify(file.filename)).update(file.buffer);
  } else if (upload) {
    hash.update(JSON.stringify(upload.attachments.map(file => [file.filename, createHash('sha256').update(file.buffer).digest('hex')])));
  }
  const digest = hash.digest('hex');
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
    if (error instanceof BadRequestException || error instanceof NotFoundException ||
      error instanceof UnauthorizedException || error instanceof ForbiddenException) {
      await db.query('DELETE FROM chat_send WHERE user_id = $1 AND request_key = $2', [userId, key]);
      throw error;
    }
    throw new ConflictException('Отправка ещё не подтверждена. Проверьте историю беседы.');
  }
  await db.query('UPDATE chat_send SET message_id = $3 WHERE user_id = $1 AND request_key = $2', [userId, key, id]);
  return { id };
}

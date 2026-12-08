import { BadRequestException, Injectable, NotFoundException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { currentUser } from '../auth/session.js';
import { db, transaction } from '../db.js';
import { fields, safeAttachmentName, text, uuid } from '../http.js';

const chunkSize = 1024 * 1024;
export type Upload = { path: string };

export function taskMultipartPayload(input: unknown) {
  const raw = text(fields(input, ['payload']).payload, 32_000);
  try { return JSON.parse(raw) as unknown; } catch { throw new BadRequestException('Неверные данные поручения'); }
}

export async function taskUploads(filenames: unknown, uploads: Upload[]) {
  if (!Array.isArray(filenames) || filenames.length !== uploads.length) {
    throw new BadRequestException('Для каждого файла укажите одно имя');
  }
  return Promise.all(uploads.map(async ({ path }, index) => {
    const filename = safeAttachmentName(text(filenames[index], 255));
    if (!filename) throw new BadRequestException('Укажите имя файла');
    return { path, filename, size: (await stat(path)).size };
  }));
}

export function uploadChunks(path: string) {
  return createReadStream(path, { highWaterMark: chunkSize });
}

@Injectable()
export class TaskResultUploadGuard implements CanActivate {
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<IncomingMessage & { params: { id: string } }>();
    const actor = await currentUser(request);
    const { rowCount } = await db.query('SELECT 1 FROM task WHERE id = $1 AND assignee_id = $2', [uuid(request.params.id), actor.id]);
    if (!rowCount) throw new NotFoundException();
    return true;
  }
}

async function readPayload(input: unknown, uploads: Upload[]) {
  if (!uploads.length) return { result: text(fields(input, ['result']).result, 4000), files: [] };
  const { result, filenames } = fields(taskMultipartPayload(input), ['result', 'filenames']);
  const files = await taskUploads(filenames, uploads);
  return { result: result === undefined || result === '' ? null : text(result, 4000), files };
}

export async function saveTaskResult(request: IncomingMessage, id: string, input: unknown, uploads: Upload[]) {
  const { result, files } = await readPayload(input, uploads);
  const hash = createHash('sha256');
  hash.update(JSON.stringify([result, files.map(({ filename, size }) => [filename, size])]));
  return transaction(async client => {
    const user = await currentUser(request, client);
    const { rows: [task] } = await client.query<{ result: string | null; result_at: Date | null; result_hash: string | null }>(
      'SELECT result, result_at, result_hash FROM task WHERE id = $1 AND assignee_id = $2 FOR UPDATE', [id, user.id]
    );
    if (!task) throw new NotFoundException();
    const submitted = task.result_at !== null || task.result !== null;

    for (const [position, file] of files.entries()) {
      const fileId = randomUUID();
      if (!submitted) await client.query(
        'INSERT INTO task_result_file (id, task_id, position, filename, size) VALUES ($1, $2, $3, $4, $5)',
        [fileId, id, position, file.filename, file.size]
      );
      // Keep database transfers bounded even for a single 100 MiB file.
      let offset = 0;
      for await (const content of uploadChunks(file.path)) {
        hash.update(content);
        if (!submitted) await client.query('INSERT INTO task_result_file_chunk (file_id, byte_offset, content) VALUES ($1, $2, $3)',
          [fileId, offset, content]);
        offset += content.length;
      }
      if (offset !== file.size) throw new Error('Вложение результата изменилось при чтении');
    }

    const fingerprint = hash.digest('hex');
    if (submitted) {
      const sameResult = task.result_hash === null ? !files.length && task.result === result : task.result_hash === fingerprint;
      if (!sameResult) throw new NotFoundException();
    } else {
      await currentUser(request, client);
      await client.query('UPDATE task SET result = $1, result_at = now(), result_hash = $2 WHERE id = $3', [result, fingerprint, id]);
    }
    return { id };
  });
}

export async function* taskFileContent(kind: 'result' | 'instruction', fileId: string, size: number) {
  let offset = 0;
  while (offset < size) {
    const { rows: [chunk] } = await db.query<{ content: Buffer }>(
      `SELECT content FROM task_${kind}_file_chunk WHERE file_id = $1 AND byte_offset = $2`, [fileId, offset]
    );
    if (!chunk) throw new Error('Вложение результата недоступно');
    offset += chunk.content.length;
    yield chunk.content;
  }
}

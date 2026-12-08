import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers, Injectable, NotFoundException,
  Param, Post, Query, Req, Res, UploadedFiles, UseGuards, UseInterceptors, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { canCreateStandaloneTask, currentUser } from '../auth/session.js';
import { chatAttachmentCount } from '../conversations/attachment.js';
import { chatAttachmentStorage } from '../conversations/attachment-storage.js';
import { db, transaction } from '../db.js';
import { attachmentHeaders, chatAttachmentLimit, download, fields, numberId, text, uuid } from '../http.js';
import { mailboxReference, materialReference, readAttachment, readSource } from '../mail/store.js';
import { saveTaskResult, taskFileContent, taskMultipartPayload, taskUploads, TaskResultUploadGuard, uploadChunks, type Upload } from './result-files.js';

const view = `id, creator_id, assignee_id,
  (SELECT creator.display_name FROM app_user creator WHERE creator.id = task.creator_id) AS creator_name,
  (SELECT assignee.display_name FROM app_user assignee WHERE assignee.id = task.assignee_id) AS assignee_name,
  CASE WHEN assignee_id = $1 OR EXISTS (
  SELECT 1 FROM mail_article a JOIN mailbox_access m USING (group_id) WHERE a.id = task.source_id AND m.user_id = $1 AND m.can_read
) OR EXISTS (SELECT 1 FROM business_grant g WHERE g.source_id = task.source_id AND g.user_id = $1 AND g.revoked_at IS NULL)
  OR EXISTS (SELECT 1 FROM task assigned WHERE assigned.source_id = task.source_id AND assigned.assignee_id = $1)
  THEN source_id END AS source_id, instruction, due_at, result, result_at`;
const visible = `(creator_id = $1 OR assignee_id = $1 OR EXISTS (
  SELECT 1 FROM business_grant g JOIN app_user u ON u.id = g.user_id
  WHERE g.user_id = $1 AND g.operation = 'department_tasks' AND g.revoked_at IS NULL
    AND u.active AND u.staff_role = 'head' AND u.department_id = g.department_id AND g.department_id = task.department_id
))`;
const taskPageSize = 50;

const taskUploadOptions = { storage: chatAttachmentStorage, limits: {
  fileSize: chatAttachmentLimit + 1, files: chatAttachmentCount, fields: 1, fieldSize: 32_000, parts: chatAttachmentCount + 2
} };

@Injectable()
export class TaskCreationUploadGuard implements CanActivate {
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<IncomingMessage>();
    const user = await currentUser(request);
    if (!request.headers['content-type']?.startsWith('multipart/form-data')) return true;
    if (await canCreateStandaloneTask(user)) return true;
    if ((await db.query('SELECT 1 FROM mailbox_access WHERE user_id = $1 AND can_read AND can_assign LIMIT 1', [user.id])).rowCount) return true;
    throw new ForbiddenException('У вас нет права создавать поручения с файлами');
  }
}

async function taskMaterials(actorId: string, taskId: string, fileId?: number) {
  const { rows: [task] } = await db.query<{ source_id: string | null; attachment_ids: string[] }>(
    `SELECT source_id, attachment_ids FROM task WHERE id = $2 AND ${visible}
     AND ($3::bigint IS NULL OR $3 = ANY(attachment_ids))`, [actorId, taskId, fileId ?? null]
  );
  if (!task?.source_id) throw new NotFoundException();
  const access = await materialReference(actorId, task.source_id, fileId);
  return { access, selected: task.attachment_ids };
}

@Controller('api/v1')
export class TasksController {
  @Get('tasks/assignees')
  async assignees(@Req() request: IncomingMessage) {
    if (!await canCreateStandaloneTask(await currentUser(request))) throw new ForbiddenException('У вас нет права создавать поручения без письма');
    return (await db.query('SELECT id, display_name FROM app_user WHERE active AND NOT technician ORDER BY display_name, id')).rows;
  }

  @Get('tasks')
  async list(@Req() request: IncomingMessage, @Query('page') rawPage?: string, @Query('scope') scope = 'all',
    @Query('q') query?: string, @Query('overdue') overdue?: string, @Query('sort') sort = 'soon') {
    const user = await currentUser(request);
    if (!['mine', 'set', 'all'].includes(scope) || !['soon', 'late'].includes(sort) ||
        (overdue !== undefined && overdue !== 'true')) throw new BadRequestException('Неверные параметры списка поручений');
    const search = query === undefined ? null : text(query, 200).trim();
    const offset = rawPage === undefined ? 0 : (numberId(rawPage) - 1) * taskPageSize;
    if (!Number.isSafeInteger(offset)) throw new BadRequestException('Неверный номер страницы');
    const direction = sort === 'late' ? 'DESC' : 'ASC';
    const { rows } = await db.query(`SELECT ${view} FROM task WHERE ${visible}
      AND ($2 = 'all' OR $2 = 'mine' AND assignee_id = $1 OR $2 = 'set' AND creator_id = $1)
      AND (NOT $3::boolean OR (result_at IS NULL AND result IS NULL AND due_at < now()))
      AND ($4::text IS NULL OR strpos(lower(instruction), lower($4)) > 0 OR EXISTS (
        SELECT 1 FROM app_user person WHERE person.id IN (task.creator_id, task.assignee_id)
        AND strpos(lower(person.display_name), lower($4)) > 0
      ))
      ORDER BY CASE WHEN result_at IS NOT NULL OR result IS NOT NULL THEN 2 WHEN due_at < now() THEN 1 ELSE 0 END,
        due_at ${direction}, task.id
      LIMIT $5 OFFSET $6`, [user.id, scope, overdue === 'true', search, taskPageSize + Number(rawPage !== undefined), offset]);
    return rawPage === undefined ? rows : { items: rows.slice(0, taskPageSize), hasMore: rows.length > taskPageSize };
  }

  @Get('tasks/:id')
  async task(@Req() request: IncomingMessage, @Param('id') id: string) {
    const user = await currentUser(request);
    const { rows: [task] } = await db.query(
      `SELECT ${view}, COALESCE((SELECT jsonb_agg(jsonb_build_object('id', f.id, 'filename', filename, 'size', size) ORDER BY position)
       FROM task_result_file f WHERE f.task_id = task.id), '[]'::jsonb) AS result_files,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('id', f.id, 'filename', filename, 'size', size) ORDER BY position)
       FROM task_instruction_file f WHERE f.task_id = task.id), '[]'::jsonb) AS instruction_files
       FROM task WHERE id = $2 AND ${visible}`, [user.id, uuid(id)]
    );
    if (!task) throw new NotFoundException();
    return task;
  }

  @Get('tasks/:id/materials')
  async materials(@Req() request: IncomingMessage, @Param('id') id: string) {
    const user = await currentUser(request);
    const taskId = uuid(id);
    const initial = await taskMaterials(user.id, taskId);
    const { article, ticket } = await readSource(initial.access);
    await currentUser(request);
    const { access, selected } = await taskMaterials(user.id, taskId);
    if (access.id !== initial.access.id) throw new NotFoundException();
    const files = article.attachments.filter(({ id }) => selected.includes(String(id)) &&
      (access.can_read || access.allowed.includes(String(id))));
    return { subject: article.subject || ticket.title, mailbox: access.address, body: article.body,
      files: files.map(({ id, filename }) => ({ id, filename })) };
  }

  @Get('tasks/:id/materials/files/:file')
  async attachment(@Req() request: IncomingMessage, @Res() response: ServerResponse,
    @Param('id') id: string, @Param('file') file: string) {
    const user = await currentUser(request);
    const taskId = uuid(id);
    const fileId = numberId(file);
    const { access } = await taskMaterials(user.id, taskId, fileId);
    await download(await readAttachment(access, fileId), response, async () => {
      await currentUser(request);
      const current = await taskMaterials(user.id, taskId, fileId);
      if (current.access.id !== access.id) throw new NotFoundException();
    });
  }

  @Post('tasks')
  @UseGuards(TaskCreationUploadGuard)
  @UseInterceptors(FilesInterceptor('file', chatAttachmentCount, taskUploadOptions))
  async assign(@Req() request: IncomingMessage, @Body() input: unknown, @Headers('idempotency-key') key: string,
    @UploadedFiles() uploads: Upload[] = []) {
    try { return await this.createTask(request, input, key, uploads); }
    finally { await Promise.all(uploads.map(file => rm(file.path, { force: true }))); }
  }

  private async createTask(request: IncomingMessage, input: unknown, key: string, uploads: Upload[]) {
    const user = await currentUser(request);
    const body = fields(uploads.length ? taskMultipartPayload(input) : input,
      ['sourceId', 'assigneeId', 'instruction', 'dueAt', 'attachmentIds', ...(uploads.length ? ['filenames'] : [])]);
    const source = body.sourceId === undefined ? null : await mailboxReference(user.id, uuid(body.sourceId), 'assign');
    if (!source && !await canCreateStandaloneTask(user)) throw new ForbiddenException('У вас нет права создавать поручения без письма');
    const instruction = text(body.instruction, 4000);
    const assignee = uuid(body.assigneeId);
    const requestKey = uuid(key);
    const due = text(body.dueAt, 32);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(due) || !Number.isFinite(Date.parse(due))) {
      throw new BadRequestException('Укажите срок');
    }
    const attachmentIds = body.attachmentIds ?? [];
    if (!Array.isArray(attachmentIds) || (!source && attachmentIds.length)) {
      throw new BadRequestException('Укажите разрешённые вложения');
    }
    const selected = [...new Set(attachmentIds.map(numberId))].sort((a, b) => a - b);
    if (source) {
      const { article } = await readSource(source);
      const available = new Set(article.attachments.map(file => file.id));
      if (selected.some(id => !available.has(id))) throw new NotFoundException();
    }
    const files = await taskUploads(body.filenames ?? [], uploads);
    const hash = createHash('sha256').update(JSON.stringify([source?.id ?? null, assignee, instruction, due, selected]));
    if (files.length) {
      hash.update(JSON.stringify(files.map(file => [file.filename, file.size])));
      for (const file of files) for await (const chunk of uploadChunks(file.path)) hash.update(chunk);
    }
    const fingerprint = hash.digest('hex');
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock_shared(840093)');
      const actor = await currentUser(request, client);
      if (!source && !await canCreateStandaloneTask(actor, client)) throw new ForbiddenException('У вас нет права создавать поручения без письма');
      const { rows: [created] } = await client.query(
        `INSERT INTO task (id, creator_id, assignee_id, source_id, instruction, due_at, attachment_ids, request_key, request_hash, department_id)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, u.department_id FROM app_user u
         WHERE u.id = $3 AND u.active AND NOT u.technician
         AND ($10::bigint IS NULL OR EXISTS (SELECT 1 FROM mailbox_access WHERE user_id = $2 AND group_id = $10 AND can_read AND can_assign))
         ON CONFLICT (creator_id, request_key) DO NOTHING RETURNING id`,
        [randomUUID(), actor.id, assignee, source?.id ?? null, instruction, due, selected, requestKey, fingerprint, source?.group_id ?? null]
      );
      if (created) {
        for (const [position, file] of files.entries()) {
          const fileId = randomUUID();
          await client.query('INSERT INTO task_instruction_file (id, task_id, position, filename, size) VALUES ($1, $2, $3, $4, $5)',
            [fileId, created.id, position, file.filename, file.size]);
          let offset = 0;
          for await (const chunk of uploadChunks(file.path)) {
            await client.query('INSERT INTO task_instruction_file_chunk (file_id, byte_offset, content) VALUES ($1, $2, $3)', [fileId, offset, chunk]);
            offset += chunk.length;
          }
          if (offset !== file.size) throw new Error('Вложение поручения изменилось при чтении');
        }
        await client.query('INSERT INTO task_outbox (task_id) VALUES ($1)', [created.id]);
        return created;
      }
      const { rows: [prior] } = await client.query(
        'SELECT id, request_hash FROM task WHERE creator_id = $1 AND request_key = $2', [actor.id, requestKey]
      );
      if (!prior) throw new NotFoundException();
      if (prior.request_hash !== fingerprint) throw new ConflictException('Ключ уже использован для другого поручения');
      return { id: prior.id };
    });
  }

  @Post('tasks/:id/result')
  @UseGuards(TaskResultUploadGuard)
  @UseInterceptors(FilesInterceptor('file', chatAttachmentCount, taskUploadOptions))
  async result(@Req() request: IncomingMessage, @Param('id') id: string, @Body() input: unknown,
    @UploadedFiles() uploads: { path: string }[] = []) {
    try { return await saveTaskResult(request, uuid(id), input, uploads); }
    finally { await Promise.all(uploads.map(file => rm(file.path, { force: true }))); }
  }

  @Get('tasks/:id/result/files/:file')
  async resultFile(@Req() request: IncomingMessage, @Res() response: ServerResponse,
    @Param('id') id: string, @Param('file') file: string) {
    await this.taskDownload('result', request, response, id, file);
  }

  @Get('tasks/:id/instruction/files/:file')
  async instructionFile(@Req() request: IncomingMessage, @Res() response: ServerResponse,
    @Param('id') id: string, @Param('file') file: string) {
    await this.taskDownload('instruction', request, response, id, file);
  }

  private async taskDownload(kind: 'result' | 'instruction', request: IncomingMessage, response: ServerResponse, id: string, file: string) {
    const user = await currentUser(request);
    const fileId = uuid(file);
    const { rows: [attachment] } = await db.query<{ filename: string; size: number }>(
      `SELECT filename, size FROM task_${kind}_file f JOIN task ON task.id = f.task_id
       WHERE task.id = $2 AND f.id = $3 AND ${visible}`, [user.id, uuid(id), fileId]
    );
    if (!attachment) throw new NotFoundException();
    response.writeHead(200, { ...attachmentHeaders(attachment.filename), 'Content-Length': attachment.size });
    await pipeline(Readable.from(taskFileContent(kind, fileId, attachment.size)), response);
  }

  @Get('notifications')
  async notifications(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    return (await db.query(
      `SELECT n.task_id, left(t.instruction, 160) AS summary, n.created_at
       FROM notification n JOIN task t ON t.id = n.task_id AND t.assignee_id = n.recipient_id
       WHERE n.recipient_id = $1 ORDER BY n.created_at DESC, n.task_id DESC LIMIT 50`, [user.id]
    )).rows;
  }
}

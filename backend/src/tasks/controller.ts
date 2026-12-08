import { BadRequestException, Body, ConflictException, Controller, Get, Headers, NotFoundException, Param, Post, Req, Res,
  UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { currentUser } from '../auth/session.js';
import { chatAttachmentCount } from '../conversations/attachment.js';
import { chatAttachmentStorage } from '../conversations/attachment-storage.js';
import { db, transaction } from '../db.js';
import { attachmentHeaders, chatAttachmentLimit, download, fields, numberId, text, uuid } from '../http.js';
import { mailboxReference, materialReference, readAttachment, readSource } from '../mail/store.js';
import { resultFileContent, saveTaskResult, TaskResultUploadGuard } from './result-files.js';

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

async function taskMaterials(actorId: string, taskId: string, fileId?: number) {
  const { rows: [task] } = await db.query<{ source_id: string; attachment_ids: string[] }>(
    `SELECT source_id, attachment_ids FROM task WHERE id = $2 AND ${visible}
     AND ($3::bigint IS NULL OR $3 = ANY(attachment_ids))`, [actorId, taskId, fileId ?? null]
  );
  if (!task) throw new NotFoundException();
  const access = await materialReference(actorId, task.source_id, fileId);
  return { access, selected: task.attachment_ids };
}

@Controller('api/v1')
export class TasksController {
  @Get('tasks')
  async list(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    return (await db.query(
      `SELECT ${view} FROM task WHERE ${visible} ORDER BY due_at LIMIT 50`, [user.id]
    )).rows;
  }

  @Get('tasks/:id')
  async task(@Req() request: IncomingMessage, @Param('id') id: string) {
    const user = await currentUser(request);
    const { rows: [task] } = await db.query(
      `SELECT ${view}, COALESCE((SELECT jsonb_agg(jsonb_build_object('id', f.id, 'filename', filename, 'size', size) ORDER BY position)
       FROM task_result_file f WHERE f.task_id = task.id), '[]'::jsonb) AS result_files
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
  async assign(@Req() request: IncomingMessage, @Body() input: unknown, @Headers('idempotency-key') key: string) {
    const user = await currentUser(request);
    const body = fields(input, ['sourceId', 'assigneeId', 'instruction', 'dueAt', 'attachmentIds']);
    const source = await mailboxReference(user.id, uuid(body.sourceId), 'assign');
    const { article } = await readSource(source);
    const instruction = text(body.instruction, 4000);
    const assignee = uuid(body.assigneeId);
    const requestKey = uuid(key);
    const due = text(body.dueAt, 32);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(due) || !Number.isFinite(Date.parse(due))) {
      throw new BadRequestException('Укажите срок');
    }
    if (!Array.isArray(body.attachmentIds) || body.attachmentIds.length > 20) {
      throw new BadRequestException('Укажите разрешённые вложения');
    }
    const selected = [...new Set(body.attachmentIds.map(numberId))].sort((a, b) => a - b);
    if (selected.some(id => !article.attachments.some(file => file.id === id))) throw new NotFoundException();
    const fingerprint = createHash('sha256').update(JSON.stringify([source.id, assignee, instruction, due, selected])).digest('hex');
    await currentUser(request);
    return transaction(async client => {
      const { rows: [created] } = await client.query(
        `INSERT INTO task (id, creator_id, assignee_id, source_id, instruction, due_at, attachment_ids, request_key, request_hash, department_id)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, u.department_id FROM app_user u
         WHERE u.id = $3 AND u.active AND NOT u.technician
         AND EXISTS (SELECT 1 FROM mailbox_access WHERE user_id = $2 AND group_id = $10 AND can_read AND can_assign)
         ON CONFLICT (creator_id, request_key) DO NOTHING RETURNING id`,
        [randomUUID(), user.id, assignee, source.id, instruction, due, selected, requestKey, fingerprint, source.group_id]
      );
      if (created) {
        await client.query('INSERT INTO task_outbox (task_id) VALUES ($1)', [created.id]);
        return created;
      }
      const { rows: [prior] } = await client.query(
        'SELECT id, request_hash FROM task WHERE creator_id = $1 AND request_key = $2', [user.id, requestKey]
      );
      if (!prior) throw new NotFoundException();
      if (prior.request_hash !== fingerprint) throw new ConflictException('Ключ уже использован для другого поручения');
      return { id: prior.id };
    });
  }

  @Post('tasks/:id/result')
  @UseGuards(TaskResultUploadGuard)
  @UseInterceptors(FilesInterceptor('file', chatAttachmentCount, {
    storage: chatAttachmentStorage,
    limits: { fileSize: chatAttachmentLimit + 1, files: chatAttachmentCount, fields: 1, fieldSize: 32_000, parts: chatAttachmentCount + 2 }
  }))
  async result(@Req() request: IncomingMessage, @Param('id') id: string, @Body() input: unknown,
    @UploadedFiles() uploads: { path: string }[] = []) {
    try { return await saveTaskResult(request, uuid(id), input, uploads); }
    finally { await Promise.all(uploads.map(file => rm(file.path, { force: true }))); }
  }

  @Get('tasks/:id/result/files/:file')
  async resultFile(@Req() request: IncomingMessage, @Res() response: ServerResponse,
    @Param('id') id: string, @Param('file') file: string) {
    const user = await currentUser(request);
    const fileId = uuid(file);
    const { rows: [attachment] } = await db.query<{ filename: string; size: number }>(
      `SELECT filename, size FROM task_result_file f JOIN task ON task.id = f.task_id
       WHERE task.id = $2 AND f.id = $3 AND ${visible}`, [user.id, uuid(id), fileId]
    );
    if (!attachment) throw new NotFoundException();
    response.writeHead(200, { ...attachmentHeaders(attachment.filename), 'Content-Length': attachment.size });
    await pipeline(Readable.from(resultFileContent(fileId, attachment.size)), response);
  }

  @Get('notifications')
  async notifications(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    return (await db.query(
      `SELECT n.task_id FROM notification n JOIN task t ON t.id = n.task_id AND t.assignee_id = n.recipient_id
       WHERE n.recipient_id = $1 ORDER BY n.created_at DESC LIMIT 50`, [user.id]
    )).rows;
  }
}

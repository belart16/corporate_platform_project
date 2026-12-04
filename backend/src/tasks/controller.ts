import { BadRequestException, Body, ConflictException, Controller, Get, Headers, NotFoundException, Param, Post, Req } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { currentUser } from '../auth/session.js';
import { db, transaction } from '../db.js';
import { fields, numberId, text, uuid } from '../http.js';
import { mailboxReference, readSource } from '../mail/store.js';

const view = 'id, creator_id, assignee_id, source_id, instruction, due_at, result, result_at';

@Controller('api/v1')
export class TasksController {
  @Get('tasks')
  async list(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    return (await db.query(
      `SELECT ${view} FROM task WHERE creator_id = $1 OR assignee_id = $1 ORDER BY due_at LIMIT 50`, [user.id]
    )).rows;
  }

  @Get('tasks/:id')
  async task(@Req() request: IncomingMessage, @Param('id') id: string) {
    const user = await currentUser(request);
    const { rows: [task] } = await db.query(
      `SELECT ${view} FROM task WHERE id = $1 AND (creator_id = $2 OR assignee_id = $2)`, [uuid(id), user.id]
    );
    if (!task) throw new NotFoundException();
    return task;
  }

  @Post('tasks')
  async assign(@Req() request: IncomingMessage, @Body() input: unknown, @Headers('idempotency-key') key: string) {
    const user = await currentUser(request);
    const body = fields(input, ['sourceId', 'assigneeId', 'instruction', 'dueAt', 'attachmentIds']);
    const source = await mailboxReference(user.id, uuid(body.sourceId));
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
    return transaction(async client => {
      const { rows: [created] } = await client.query(
        `INSERT INTO task (id, creator_id, assignee_id, source_id, instruction, due_at, attachment_ids, request_key, request_hash)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9 FROM app_user u
         WHERE u.id = $3 AND u.active AND NOT u.technician
         AND EXISTS (SELECT 1 FROM mailbox_grant WHERE user_id = $2 AND group_id = $10)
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
  async result(@Req() request: IncomingMessage, @Param('id') id: string, @Body() input: unknown) {
    const user = await currentUser(request);
    const { result } = fields(input, ['result']);
    const { rows: [task] } = await db.query(
      `UPDATE task SET result = $1, result_at = COALESCE(result_at, now())
       WHERE id = $2 AND assignee_id = $3 AND (result IS NULL OR result = $1) RETURNING id`,
      [text(result, 4000), uuid(id), user.id]
    );
    if (!task) throw new NotFoundException();
    return task;
  }

  @Get('notifications')
  async notifications(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    return (await db.query(
      'SELECT task_id FROM notification WHERE recipient_id = $1 ORDER BY created_at DESC LIMIT 50', [user.id]
    )).rows;
  }
}

import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers,
  NotFoundException, Param, Post, Req, Res, ServiceUnavailableException
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { currentUser } from '../auth/session.js';
import { db } from '../db.js';
import { download, fields, numberId, text, uuid } from '../http.js';
import { zammad, type Article } from '../integrations/zammad/client.js';
import { materialReference, mailboxReference, mayReplyFromMailbox, readAttachment, readSource, type Reference } from './store.js';
import { signedBody } from './webhook.js';

function mailMetadata(article?: Article) {
  const sender = article?.from;
  const issued = article?.created_at;
  return {
    sender: typeof sender === 'string' && sender.trim() ? sender : null,
    created_at: typeof issued === 'string' && Number.isFinite(Date.parse(issued)) ? new Date(issued).toISOString() : null
  };
}

@Controller('api/v1')
export class MailController {
  @Get('mail/articles')
  async list(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    const { rows } = await db.query<Reference>(
      `SELECT a.*, m.address FROM mail_article a JOIN mailbox m USING (group_id)
       JOIN mailbox_access g USING (group_id) WHERE g.user_id = $1 AND g.can_read ORDER BY a.article_id DESC LIMIT 25`, [user.id]
    );
    const result = [];
    for (const ref of rows) {
      try {
        const { ticket, article } = await readSource(ref);
        result.push({ id: ref.id, mailbox: ref.address, subject: article.subject || ticket.title, group: ref.group_id, ...mailMetadata(article) });
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
      }
    }
    await currentUser(request);
    const { rows: groups } = await db.query<{ group_id: string }>(
      'SELECT group_id FROM mailbox_access WHERE user_id = $1 AND can_read', [user.id]);
    const readable = new Set(groups.map(row => row.group_id));
    return result.filter(entry => readable.has(entry.group)).map(({ group, ...entry }) => entry);
  }

  @Get('mail/articles/:id')
  async article(@Req() request: IncomingMessage, @Param('id') id: string) {
    const user = await currentUser(request);
    const ref = await materialReference(user.id, uuid(id));
    const { article, ticket } = await readSource(ref);
    await currentUser(request);
    const access = await materialReference(user.id, ref.id);
    const files = article.attachments.filter(file => access.can_read || access.allowed.includes(String(file.id)));
    const canAssign = access.can_read && access.can_assign;
    const assignees = canAssign ? (await db.query(`SELECT id, display_name FROM app_user
      WHERE active AND NOT technician AND id <> $1 ORDER BY display_name, id`, [user.id])).rows : undefined;
    return { id: ref.id, mailbox: ref.address, subject: article.subject || ticket.title, body: article.body,
      ...mailMetadata(access.can_read ? article : undefined),
      canAssign, canReply: access.can_read && access.can_reply, assignees,
      files: files.map(({ id, filename }) => ({ id, filename })) };
  }

  @Get('mail/articles/:id/files/:file')
  async attachment(@Req() request: IncomingMessage, @Res() response: ServerResponse,
    @Param('id') id: string, @Param('file') file: string) {
    const user = await currentUser(request);
    const fileId = numberId(file);
    const ref = await materialReference(user.id, uuid(id), fileId);
    await download(await readAttachment(ref, fileId), response, async () => {
      await currentUser(request);
      await materialReference(user.id, ref.id, fileId);
    });
  }

  @Post('mail/replies')
  async reply(@Req() request: IncomingMessage, @Body() input: unknown, @Headers('idempotency-key') key: string) {
    const user = await currentUser(request);
    const body = fields(input, ['sourceId', 'body', 'confirmed']);
    if (body.confirmed !== true) throw new BadRequestException('Подтвердите отправку ответа');
    const content = text(body.body, 4000);
    const ref = await mailboxReference(user.id, uuid(body.sourceId), 'reply');
    const { ticket, article } = await readSource(ref);
    if (!/^(?:[^<>\r\n]+<)?sender@example\.test>?$/i.test(article.from) || !article.message_id) {
      throw new BadRequestException('Ответ разрешён только на синтетическое письмо стенда');
    }
    const requestHash = createHash('sha256').update(JSON.stringify([ref.id, content])).digest('hex');
    const requestKey = uuid(key);
    const id = randomUUID();
    await currentUser(request);
    await mailboxReference(user.id, ref.id, 'reply');
    const reserved = await db.query(
      `INSERT INTO mail_reply (id, actor_id, request_key, source_id, request_hash)
       SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM mailbox_access g JOIN mail_article a USING (group_id)
         WHERE a.id = $4 AND g.user_id = $2 AND g.can_read AND ${mayReplyFromMailbox})
       ON CONFLICT (actor_id, request_key) DO NOTHING`,
      [id, user.id, requestKey, ref.id, requestHash]
    );
    if (!reserved.rowCount) {
      await mailboxReference(user.id, ref.id, 'reply');
      const { rows: [saved] } = await db.query(
        'SELECT id, request_hash, external_article_id FROM mail_reply WHERE actor_id = $1 AND request_key = $2',
        [user.id, requestKey]
      );
      if (!saved) throw new NotFoundException();
      if (saved.request_hash !== requestHash) throw new ConflictException('Ключ уже использован для другого ответа');
      return { id: saved.id, status: saved.external_article_id ? 'accepted' : 'verify_delivery' };
    }
    try {
      const outgoing = await zammad<Article>('ticket_articles', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket_id: ticket.id, body: content, type: 'email', sender: 'Agent',
          internal: false, to: 'sender@example.test', subject: 'Re: ' + (article.subject || ticket.title),
          in_reply_to: article.message_id, references: article.message_id, content_type: 'text/plain' })
      });
      await db.query('UPDATE mail_reply SET external_article_id = $1 WHERE id = $2', [outgoing.id, id]);
      return { id, status: 'accepted' };
    } catch {
      // A network failure can occur after acceptance. The intent stays reserved for verification.
      return { id, status: 'verify_delivery' };
    }
  }
}

@Controller('internal')
export class MailWebhookController {
  @Post('zammad/webhook')
  async receive(@Req() request: IncomingMessage & { rawBody?: Buffer }, @Body() body: { ticket?: { id?: number } },
    @Headers('x-zammad-delivery') delivery: string, @Headers('x-hub-signature-256') signature: string) {
    const secret = process.env.ZAMMAD_WEBHOOK_SECRET;
    if (!secret) throw new ServiceUnavailableException();
    if (!request.rawBody || !signedBody(request.rawBody, signature ?? '', secret)) throw new ForbiddenException();
    if (!/^[\w-]{1,128}$/.test(delivery ?? '')) throw new BadRequestException();
    await db.query('INSERT INTO mail_event(delivery_id,ticket_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [delivery, numberId(body?.ticket?.id)]);
    return { status: 'ok' };
  }
}

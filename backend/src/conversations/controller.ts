import {
  BadRequestException, Body, Controller, Get, Headers, NotFoundException, Param, Post, Query, Req, Res,
  UploadedFiles, UseGuards, UseInterceptors
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { openAsBlob } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { currentUser, requireTechnician } from '../auth/session.js';
import { db, transaction } from '../db.js';
import { chatAttachmentLimit, downloadChatFile, fields, numberId, text, uuid } from '../http.js';
import { directRecipients, fileFor, history, individual, messageView, queue, requireSubscription, subscribedMessages,
  subscriptions, visibleMessage, zulip, type Message } from '../integrations/zulip/client.js';
import { sendMessage } from './send.js';
import { chatAttachmentCount, ChatUploadGuard, uploadPayload, type ChatAttachment } from './attachment.js';
import { chatAttachmentStorage } from './attachment-storage.js';

@Controller('api/v1')
export class ConversationsController {
  @Get('people')
  async people(@Req() request: IncomingMessage) {
    await currentUser(request);
    const { rows } = await db.query(
      `SELECT u.id, u.display_name, u.permission_director AS director, EXISTS (SELECT 1 FROM zulip_identity z
        WHERE z.user_id = u.id AND NOT z.revoke_pending AND z.credential <> '') AS chat_ready
       FROM app_user u WHERE u.active AND NOT u.technician ORDER BY u.display_name, u.id`
    );
    return rows;
  }

  @Get('channels')
  async channels(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    const channels = await subscriptions(await individual(user.id));
    await currentUser(request);
    return channels.map(({ stream_id, name, invite_only }) => ({ id: stream_id, name, private: invite_only }));
  }

  @Get('channels/:id/topics')
  async topics(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const id = numberId(rawId);
    const credential = await individual((await currentUser(request)).id);
    await requireSubscription(credential, id);
    const { topics } = await zulip<{ topics: { name: string }[] }>(`users/me/${id}/topics?allow_empty_topic_name=true`, credential);
    await requireSubscription(credential, id);
    await currentUser(request);
    return topics.map(topic => topic.name);
  }

  @Get('channels/:id/messages')
  async channelHistory(@Req() request: IncomingMessage, @Param('id') rawId: string, @Query('topic') name?: string) {
    const id = numberId(rawId);
    const credential = await individual((await currentUser(request)).id);
    await requireSubscription(credential, id);
    const topic = name === undefined || name === '' ? name : text(name, 60).trim();
    const messages = await history(credential, undefined, undefined, { id, topic });
    await currentUser(request);
    return messages.map(messageView);
  }

  @Get('messages')
  async history(@Req() request: IncomingMessage, @Query('q') search?: string, @Query('conversation') conversation?: string) {
    const user = await currentUser(request);
    const credential = await individual(user.id);
    const recipients = conversation === undefined ? undefined : await directRecipients(numberId(conversation), credential);
    const messages = await history(credential, search ? text(search, 100) : undefined, recipients);
    await currentUser(request);
    return messages.map(messageView);
  }

  @Get('messages/:id')
  async message(@Req() request: IncomingMessage, @Param('id') id: string) {
    const user = await currentUser(request);
    const message = await visibleMessage(numberId(id), await individual(user.id));
    await currentUser(request);
    return messageView(message);
  }

  @Post('messages')
  async send(@Req() request: IncomingMessage, @Body() input: unknown, @Headers('idempotency-key') key?: string) {
    return this.deliver(request, input, key);
  }

  @Post('messages/with-file')
  @UseGuards(ChatUploadGuard)
  @UseInterceptors(FilesInterceptor('file', chatAttachmentCount, {
    storage: chatAttachmentStorage,
    limits: { fileSize: chatAttachmentLimit + 1, files: chatAttachmentCount, fields: 1, fieldSize: 32_000, parts: chatAttachmentCount + 2 }
  }))
  async sendFile(@Req() request: IncomingMessage, @Body() input: unknown, @UploadedFiles() uploads: { path: string }[] = [],
    @Headers('idempotency-key') key?: string) {
    try {
      const requestKey = uuid(key);
      const files = await Promise.all(uploads.map(file => openAsBlob(file.path)));
      const { message, attachments } = await uploadPayload(input, files);
      return await this.deliver(request, message, requestKey, attachments);
    } finally {
      await Promise.all(uploads.map(file => rm(file.path, { force: true })));
    }
  }

  private async deliver(request: IncomingMessage, input: unknown, key?: string, attachments?: ChatAttachment[]) {
    const user = await currentUser(request);
    const body = fields(input, ['recipientId', 'recipientIds', 'replyTo', 'channelId', 'topic', 'content']);
    if ([body.recipientId, body.recipientIds, body.replyTo, body.channelId].filter(value => value !== undefined).length !== 1 ||
      (body.channelId === undefined && body.topic !== undefined)) {
      throw new BadRequestException('Укажите получателей, сообщение беседы или канал');
    }
    const content = attachments && body.content === '' ? '' : text(body.content, 4_000);
    const requestKey = key === undefined ? undefined : uuid(key);
    const credential = await individual(user.id);
    if (body.channelId !== undefined) {
      const channelId = numberId(body.channelId);
      const topic = body.topic === '' ? '' : text(body.topic, 60).trim();
      const authorize = async () => {
        await requireSubscription(credential, channelId);
        await currentUser(request);
      };
      await authorize();
      return sendMessage(user.id, credential, { channelId, topic }, content, requestKey, attachments && { attachments, authorize });
    }
    const recipients = body.replyTo === undefined ? body.recipientIds ?? [body.recipientId]
      : await directRecipients(numberId(body.replyTo), credential);
    if (!Array.isArray(recipients) || !recipients.length || recipients.length > 20) {
      throw new BadRequestException('Выберите от одного до 20 получателей');
    }
    const ids = body.replyTo === undefined ? recipients.map(uuid) : recipients;
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Получатели не должны повторяться');
    const { rows } = await db.query<{ external_id: string }>(
      `SELECT z.external_id FROM zulip_identity z JOIN app_user u ON u.id = z.user_id
       WHERE ${body.replyTo === undefined ? 'u.id = ANY($1::uuid[])' : 'z.external_id = ANY($1::bigint[])'}
        AND u.active AND NOT u.technician AND NOT z.revoke_pending AND z.credential <> ''`, [ids]
    );
    if (rows.length !== ids.length) throw new NotFoundException('Один из получателей недоступен');
    const externalIds = rows.map(row => Number(row.external_id)).sort((a, b) => a - b);
    const others = externalIds.filter(id => id !== credential.externalId);
    await currentUser(request);
    return sendMessage(user.id, credential, others.length ? others : externalIds, content, requestKey,
      attachments && { attachments, authorize: () => currentUser(request) });
  }

  @Get('messages/:id/files/:index')
  async file(@Req() request: IncomingMessage, @Res() response: ServerResponse,
    @Param('id') id: string, @Param('index') index: string) {
    const user = await currentUser(request);
    const file = await fileFor(numberId(id), numberId(index), await individual(user.id));
    await downloadChatFile(file.response, response, async () => {
      await file.authorize();
      await currentUser(request);
    }, file.filename);
  }

  @Get('events')
  async events(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    const user = await currentUser(request);
    const credential = await individual(user.id);
    let active = await queue(credential);
    let cursor = /^\d+$/.test(String(request.headers['last-event-id']))
      ? Number(request.headers['last-event-id']) : undefined;
    const emit = (message: Message) => {
      response.write(`id: ${message.id}\nevent: message\ndata: ${JSON.stringify(messageView(message))}\n\n`);
      cursor = Math.max(cursor ?? 0, message.id);
    };
    try {
      await currentUser(request);
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no'
      });
      response.write(': connected\n\n');
      // shortcut: the E00 history window is bounded to 100 messages; paginate from the cursor for E02.
      const recent = await history(credential);
      await currentUser(request);
      if (cursor === undefined) {
        cursor = recent.at(-1)?.id ?? 0;
        response.write(`id: ${cursor}\nevent: cursor\ndata: {}\n\n`);
      } else {
        for (const message of recent) if (message.id > cursor) emit(message);
      }
      while (!response.destroyed) {
        const query = new URLSearchParams({ queue_id: active.queue_id, last_event_id: String(active.last_event_id) });
        const result = await zulip<{ code?: string; events: { id: number; type: string; op?: string; message?: Message }[] }>(
          'events?' + query, credential
        );
        if (response.destroyed) break;
        await currentUser(request);
        if (result.code === 'BAD_EVENT_QUEUE_ID') {
          active = await queue(credential);
          response.write('event: channels-changed\ndata: {}\n\n');
          const messages = await history(credential);
          await currentUser(request);
          for (const message of messages) if (message.id > cursor!) emit(message);
          continue;
        }
        if (result.events.some(event => event.type === 'subscription' && (event.op === 'add' || event.op === 'remove'))) {
          response.write('event: channels-changed\ndata: {}\n\n');
        }
        const messages = await subscribedMessages(credential, result.events.flatMap(event => event.message ? [event.message] : []));
        await currentUser(request);
        for (const message of messages) if (message.id > cursor!) emit(message);
        active.last_event_id = result.events.at(-1)?.id ?? active.last_event_id;
        response.write(': heartbeat\n\n');
      }
    } catch (error) {
      if (!response.headersSent) throw error;
      // Reconnect through a fresh authenticated SSE request.
    } finally {
      if (response.headersSent) response.end();
      const query = new URLSearchParams({ queue_id: active.queue_id });
      await zulip('events?' + query, credential, { method: 'DELETE' }).catch(() => undefined);
    }
  }

  @Post('users/:id/deactivate')
  async deactivate(@Req() request: IncomingMessage, @Param('id') id: string) {
    await requireTechnician(request);
    const target = uuid(id);
    await transaction(async client => {
      const result = await client.query('UPDATE app_user SET active = false WHERE id = $1 AND NOT technician AND NOT permission_director', [target]);
      if (!result.rowCount) throw new NotFoundException();
      await client.query('DELETE FROM app_session WHERE user_id = $1', [target]);
      await client.query("UPDATE zulip_identity SET revoke_pending = true WHERE user_id = $1 AND credential <> ''", [target]);
      await client.query(
        `INSERT INTO staff_chat_job (user_id) SELECT $1::uuid
         WHERE EXISTS (SELECT 1 FROM zulip_identity WHERE user_id = $1 AND revoke_pending)
            OR EXISTS (SELECT 1 FROM staff_chat_job WHERE user_id = $1)
         ON CONFLICT (user_id) DO UPDATE SET failed = false, available_at = now()`, [target]
      );
    });
    return { status: 'ok' };
  }
}

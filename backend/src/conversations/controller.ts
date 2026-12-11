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
import { addReadFlag, chatUnread, clearDirectChat, directRecipients, fileFor, getMessageActivity, history, individual, messageView, readChatMessages,
  recentChats, requireSubscription, setMessageActivity, subscriptions, visibleMessage, zulip } from '../integrations/zulip/client.js';
import { sendMessage } from './send.js';
import { chatAttachmentCount, ChatUploadGuard, uploadPayload, type ChatAttachment } from './attachment.js';
import { chatAttachmentStorage } from './attachment-storage.js';
import { chatEvents } from './events.js';
import { canStartDirectContact, contactDirectory } from '../staff/directory.js';
import { availableTopics, channelMetadata, createIndependentTopic, independentTopics, invitationNotices, resolveChannelTopic,
  topicName } from './channel-management.js';

function historyPosition(before: unknown, around: unknown, after: unknown) {
  if ([before, around, after].filter(value => value !== undefined).length > 1) {
    throw new BadRequestException('Укажите одну позицию в истории');
  }
  return { before: before === undefined ? undefined : numberId(before), around: around === undefined ? undefined : numberId(around),
    after: after === undefined ? undefined : numberId(after) };
}

@Controller('api/v1')
export class ConversationsController {
  @Get('people')
  async people(@Req() request: IncomingMessage) {
    return contactDirectory((await currentUser(request)).id);
  }

  @Get('channels')
  async channels(@Req() request: IncomingMessage) {
    const user = await currentUser(request);
    const channels = await subscriptions(await individual(user.id));
    const ids = channels.map(channel => channel.stream_id);
    const [metadata, notices] = await Promise.all([channelMetadata(user.id, ids), invitationNotices(ids, user.id, true)]);
    const arrivals = new Map<number, (typeof notices)[number]>();
    for (const notice of notices) if (!arrivals.has(notice.channelId)) arrivals.set(notice.channelId, notice);
    await currentUser(request);
    return channels.map(({ stream_id, name, invite_only }) => ({ id: stream_id, name, private: invite_only,
      managed: metadata.has(stream_id), ...metadata.get(stream_id), arrival: arrivals.get(stream_id) }));
  }

  @Get('channels/:id/notices')
  async notices(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const user = await currentUser(request);
    const id = numberId(rawId);
    const credential = await individual(user.id);
    await requireSubscription(credential, id);
    const result = await invitationNotices([id], user.id);
    await requireSubscription(credential, id);
    await currentUser(request);
    return result.reverse();
  }

  @Get('chat/direct/:id')
  async direct(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const user = await currentUser(request);
    const target = uuid(rawId);
    if (!await canStartDirectContact(user.id, target)) throw new NotFoundException();
    const [credential, recipient] = await Promise.all([individual(user.id), individual(target)]);
    const result = await history(credential, { recipients: [recipient.externalId] });
    await currentUser(request);
    if (!await canStartDirectContact(user.id, target)) throw new NotFoundException();
    const latest = result.at(-1);
    return latest ? messageView(latest, credential.externalId) : null;
  }

  @Post('chat/direct/:id/clear')
  async clearDirect(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const credential = await individual((await currentUser(request)).id);
    return clearDirectChat(numberId(rawId), credential, () => currentUser(request));
  }

  @Post('chat/read-scope')
  async readScope(@Req() request: IncomingMessage, @Body() input: unknown) {
    const user = await currentUser(request);
    const { channelId, anchor, topic } = fields(input, ['channelId', 'anchor', 'topic']);
    if ((anchor === undefined) === (channelId === undefined) || (channelId === undefined && topic !== undefined)) {
      throw new BadRequestException('Укажите беседу или канал');
    }
    const credential = await individual(user.id);
    const recipients = anchor === undefined ? undefined : await directRecipients(numberId(anchor), credential);
    const channel = channelId === undefined ? undefined : await resolveChannelTopic(numberId(channelId),
      topic === undefined || topic === '' ? topic : text(topic, 60).trim(), credential);
    if (channel) await requireSubscription(credential, channel.id);
    let before: number | undefined;
    for (;;) {
      const unread = await history(credential, { channel, recipients, before, unread: true });
      if (!unread.length) return { status: 'ok' };
      await currentUser(request);
      await addReadFlag(credential, unread.map(message => message.id));
      before = unread[0].id;
    }
  }

  @Get('chat/recent')
  async recent(@Req() request: IncomingMessage) {
    const messages = await recentChats(await individual((await currentUser(request)).id));
    await currentUser(request);
    return messages;
  }

  @Get('chat/unread')
  async unread(@Req() request: IncomingMessage) {
    const counts = await chatUnread(await individual((await currentUser(request)).id));
    await currentUser(request);
    return counts;
  }

  @Post('chat/read')
  async readVisible(@Req() request: IncomingMessage, @Body() input: unknown) {
    const user = await currentUser(request);
    const { ids } = fields(input, ['ids']);
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(id => typeof id !== 'number')) {
      throw new BadRequestException('Укажите от одного до 100 идентификаторов сообщений');
    }
    await readChatMessages(await individual(user.id), [...new Set(ids.map(numberId))], () => currentUser(request));
    return { status: 'ok' };
  }

  @Get('channels/:id/topics')
  async topics(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const id = numberId(rawId);
    const credential = await individual((await currentUser(request)).id);
    if (await independentTopics(id)) {
      const current = (await subscriptions(credential)).map(item => item.stream_id);
      const topics = await availableTopics(id, current);
      if (!current.includes(id) && !topics.length) throw new NotFoundException();
      await currentUser(request);
      return topics.map(topic => topic.name);
    }
    await requireSubscription(credential, id);
    const { topics } = await zulip<{ topics: { name: string }[] }>(`users/me/${id}/topics?allow_empty_topic_name=true`, credential);
    const { rows } = await db.query<{ name: string }>(
      'SELECT name FROM channel_topic_draft WHERE channel_id = $1 ORDER BY created_at DESC, name', [id]
    );
    await requireSubscription(credential, id);
    await currentUser(request);
    const names = new Map(topics.map(({ name }) => [name.toLowerCase(), name]));
    for (const { name } of rows) if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    return [...names.values()];
  }

  @Post('channels/:id/topics')
  async addTopic(@Req() request: IncomingMessage, @Param('id') rawId: string, @Body() input: unknown) {
    const user = await currentUser(request);
    const id = numberId(rawId);
    const name = topicName(fields(input, ['name']).name);
    const credential = await individual(user.id);
    await requireSubscription(credential, id);
    if (await independentTopics(id)) return createIndependentTopic(request, id, name);
    const { stream } = await zulip<{ stream: { topics_policy?: string; is_archived?: boolean } }>(`streams/${id}`, credential);
    if (stream.is_archived || stream.topics_policy === 'empty_topic_only') throw new NotFoundException();
    const { topics } = await zulip<{ topics: { name: string }[] }>(`users/me/${id}/topics?allow_empty_topic_name=true`, credential);
    const existing = topics.find(topic => topic.name.toLowerCase() === name.toLowerCase());
    await requireSubscription(credential, id);
    await currentUser(request);
    if (existing) return existing;
    const { rows: [topic] } = await db.query<{ name: string }>(`INSERT INTO channel_topic_draft (channel_id, name)
      VALUES ($1, $2) ON CONFLICT (channel_id, lower(name)) DO UPDATE SET name = channel_topic_draft.name RETURNING name`, [id, name]);
    return topic;
  }

  @Get('channels/:id/messages')
  async channelHistory(@Req() request: IncomingMessage, @Param('id') rawId: string, @Query('topic') name?: string,
    @Query('before') before?: string, @Query('around') around?: string, @Query('after') after?: string, @Query('q') search?: string) {
    const credential = await individual((await currentUser(request)).id);
    const topic = name === undefined || name === '' ? name : text(name, 60).trim();
    const channel = await resolveChannelTopic(numberId(rawId), topic, credential);
    await requireSubscription(credential, channel.id);
    const position = historyPosition(before, around, after);
    const messages = await history(credential, { channel, ...position, search: search ? text(search, 100) : undefined });
    if (position.around !== undefined && !messages.some(message => message.id === position.around)) throw new NotFoundException();
    await currentUser(request);
    return messages.map(message => messageView(message, credential.externalId));
  }

  @Get('messages')
  async history(@Req() request: IncomingMessage, @Query('q') search?: string, @Query('conversation') conversation?: string,
    @Query('before') before?: string, @Query('around') around?: string, @Query('unread') unread?: string,
    @Query('starred') starred?: string, @Query('after') after?: string) {
    const user = await currentUser(request);
    const credential = await individual(user.id);
    const position = historyPosition(before, around, after);
    if ((unread !== undefined && unread !== 'true') || (starred !== undefined && starred !== 'true') ||
        (position.around !== undefined && conversation === undefined)) {
      throw new BadRequestException('Неверные параметры истории');
    }
    const recipients = conversation === undefined ? undefined : await directRecipients(numberId(conversation), credential);
    const messages = await history(credential, { search: search ? text(search, 100) : undefined, recipients, ...position,
      unread: unread === 'true', starred: starred === 'true' });
    if (position.around !== undefined && !messages.some(message => message.id === position.around)) throw new NotFoundException();
    await currentUser(request);
    return messages.map(message => messageView(message, credential.externalId));
  }

  @Get('chat/message-activity')
  async activity(@Req() request: IncomingMessage, @Query('ids') query: unknown) {
    const credential = await individual((await currentUser(request)).id);
    const ids = text(query, 1_700).split(',').map(numberId);
    if (ids.length > 100) throw new BadRequestException('Допустимо не более 100 сообщений');
    const items = await getMessageActivity(credential, [...new Set(ids)]);
    await currentUser(request);
    return items;
  }

  @Post('messages/:id/activity')
  async updateActivity(@Req() request: IncomingMessage, @Param('id') rawId: string, @Body() input: unknown) {
    const credential = await individual((await currentUser(request)).id);
    const { selection, selected } = fields(input, ['selection', 'selected']);
    if (typeof selected !== 'boolean') throw new BadRequestException('Укажите состояние отметки или реакции');
    return setMessageActivity(credential, numberId(rawId), selection, selected, () => currentUser(request));
  }

  @Get('messages/:id')
  async message(@Req() request: IncomingMessage, @Param('id') id: string) {
    const user = await currentUser(request);
    const credential = await individual(user.id);
    const message = await visibleMessage(numberId(id), credential);
    await currentUser(request);
    return messageView(message, credential.externalId);
  }

  @Post('messages/:id/read')
  async read(@Req() request: IncomingMessage, @Param('id') rawId: string) {
    const id = numberId(rawId);
    const credential = await individual((await currentUser(request)).id);
    await visibleMessage(id, credential);
    await currentUser(request);
    await addReadFlag(credential, [id]);
    return { status: 'ok' };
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
      const requestedTopic = body.topic === '' ? '' : text(body.topic, 60).trim();
      const { id: channelId, topic = '' } = await resolveChannelTopic(numberId(body.channelId), requestedTopic, credential);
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
    const authorize = async () => {
      await currentUser(request);
      if (body.replyTo === undefined && !(await Promise.all(ids.map(id => canStartDirectContact(user.id, String(id))))).every(Boolean)) {
        throw new NotFoundException('Один из получателей недоступен');
      }
    };
    const { rows } = await db.query<{ external_id: string }>(
      `SELECT z.external_id FROM zulip_identity z JOIN app_user u ON u.id = z.user_id
       WHERE ${body.replyTo === undefined ? 'u.id = ANY($1::uuid[])' : 'z.external_id = ANY($1::bigint[])'}
        AND u.active AND NOT u.technician AND NOT z.revoke_pending AND z.credential <> ''`, [ids]
    );
    if (rows.length !== ids.length) throw new NotFoundException('Один из получателей недоступен');
    const externalIds = rows.map(row => Number(row.external_id)).sort((a, b) => a - b);
    const others = externalIds.filter(id => id !== credential.externalId);
    await authorize();
    return sendMessage(user.id, credential, others.length ? others : externalIds, content, requestKey,
      attachments && { attachments, authorize });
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
  events(@Req() request: IncomingMessage, @Res() response: ServerResponse, @Query('after') after?: string) {
    return chatEvents(request, response, after);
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

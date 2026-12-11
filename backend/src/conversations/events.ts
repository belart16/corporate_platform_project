import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { currentUser } from '../auth/session.js';
import { getMessageActivity, history, individual, messageView, queue, recoveryPage, subscribedMessages, zulip,
  type Message } from '../integrations/zulip/client.js';

type QueueEvent = { id: number; type: string; op?: string; flag?: string; flags?: string[]; message?: Message;
  message_id?: number; messages?: number[] };

export async function chatEvents(request: IncomingMessage, response: ServerResponse, after?: string) {
  const credential = await individual((await currentUser(request)).id);
  const connection = new AbortController();
  const close = () => connection.abort();
  const { signal } = connection;
  response.once('close', close);
  if (response.destroyed) close();
  const upstreamSignal = () => AbortSignal.any([signal, AbortSignal.timeout(75_000)]);
  const rawCursor = request.headers['last-event-id'] ?? after;
  const resumed = typeof rawCursor === 'string' && /^\d+$/.test(rawCursor) && Number.isSafeInteger(Number(rawCursor));
  let cursor = resumed ? Number(rawCursor) : 0;
  let active: Awaited<ReturnType<typeof queue>> | undefined;

  async function emit(messages: Message[]) {
    for (const message of messages) {
      if (message.id <= cursor) continue;
      signal.throwIfAborted();
      const frame = `id: ${message.id}\nevent: message\ndata: ${JSON.stringify(messageView(message, credential.externalId))}\n\n`;
      if (!response.write(frame)) await once(response, 'drain', { signal });
      cursor = message.id;
    }
  }

  async function replay() {
    let anchor = cursor;
    for (;;) {
      const { messages, foundNewest } = await recoveryPage(credential, anchor, signal);
      const last = messages.at(-1)?.id;
      if (last === undefined || last <= anchor) break;
      const allowed = await subscribedMessages(credential, messages);
      await currentUser(request);
      await emit(allowed);
      if (foundNewest) break;
      anchor = last;
    }
    response.write('event: ready\ndata: {}\n\n');
  }

  try {
    // Keep the registration result so it can be deleted even if the browser closed during registration.
    active = await queue(credential);
    signal.throwIfAborted();
    if (!resumed) cursor = (await history(credential)).at(-1)?.id ?? 0;
    await currentUser(request);
    signal.throwIfAborted();
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Accel-Buffering': 'no'
    });
    response.write(': connected\n\n');
    if (resumed) await replay();
    else response.write(`id: ${cursor}\nevent: cursor\ndata: {}\n\nevent: ready\ndata: {}\n\n`);

    while (!signal.aborted) {
      const query = new URLSearchParams({ queue_id: active.queue_id, last_event_id: String(active.last_event_id) });
      const result = await zulip<{ code?: string; events: QueueEvent[] }>('events?' + query, credential, { signal: upstreamSignal() });
      signal.throwIfAborted();
      await currentUser(request);
      if (result.code === 'BAD_EVENT_QUEUE_ID') {
        response.write('event: channels-changed\ndata: {}\n\n');
        active = await queue(credential);
        await replay();
        continue;
      }

      const { events } = result;
      if (events.some(event => event.type === 'subscription' && (event.op === 'add' || event.op === 'remove'))) {
        response.write('event: channels-changed\ndata: {}\n\n');
      }
      const candidates = events.flatMap(({ message, flags }) => message ? [{ ...message, flags: message.flags ?? flags }] : []);
      if (candidates.length) {
        const messages = await subscribedMessages(credential, candidates);
        await currentUser(request);
        await emit(messages.sort((a, b) => a.id - b.id));
      }
      if (events.some(event => event.type === 'update_message_flags' && event.flag === 'read')) {
        response.write('event: unread-changed\ndata: {}\n\n');
      }
      const stars = new Set(events.flatMap(event => event.type === 'update_message_flags' && event.flag === 'starred' ? event.messages ?? [] : []));
      const ids = [...new Set([...stars, ...events.flatMap(event => event.type === 'reaction' && event.message_id !== undefined ? [event.message_id] : [])])];
      for (let offset = 0; offset < ids.length; offset += 100) {
        const items = await getMessageActivity(credential, ids.slice(offset, offset + 100));
        await currentUser(request);
        signal.throwIfAborted();
        if (items.length) {
          const frame = `event: message-activity\ndata: ${JSON.stringify({ items, stars: items.some(item => stars.has(item.id)) })}\n\n`;
          if (!response.write(frame)) await once(response, 'drain', { signal });
        }
      }
      active.last_event_id = events.at(-1)?.id ?? active.last_event_id;
      response.write(': heartbeat\n\n');
    }
  } catch (error) {
    // EventSource reopens with the last message it received.
    if (!response.headersSent && !signal.aborted) throw error;
  } finally {
    response.off('close', close);
    if (response.headersSent) response.end();
    if (active) {
      const query = new URLSearchParams({ queue_id: active.queue_id });
      await zulip('events?' + query, credential, { method: 'DELETE', signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
    }
  }
}

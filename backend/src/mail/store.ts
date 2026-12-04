import { NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { canonicalMessageId, isIncoming, zammad, type Article, type Ticket } from '../integrations/zammad/client.js';

export type Reference = { id: string; group_id: string; ticket_id: string; article_id: string; address: string };

export async function importTicket(ticket: Ticket) {
  const { rows: [mailbox] } = await db.query('SELECT group_id FROM mailbox WHERE group_id = $1', [ticket.group_id]);
  if (!mailbox) return;
  const articles = await zammad<Article[]>('ticket_articles/by_ticket/' + ticket.id);
  for (const article of articles) {
    if (!isIncoming(article) || article.ticket_id !== ticket.id) continue;
    await db.query(
      `INSERT INTO mail_article (id, group_id, ticket_id, article_id, message_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [randomUUID(), ticket.group_id, ticket.id, article.id, canonicalMessageId(article.message_id)]
    );
  }
}

export async function syncMailbox() {
  const batchSize = 50;
  for (let page = 1; ; page++) {
    const tickets = await zammad<Ticket[]>(`tickets?page=${page}&per_page=${batchSize}`);
    for (const ticket of tickets) await importTicket(ticket);
    if (tickets.length < batchSize) break;
  }
}

export async function consumeWebhooks() {
  const { rows } = await db.query<{ delivery_id: string; ticket_id: string }>(
    'SELECT delivery_id, ticket_id FROM mail_event WHERE processed_at IS NULL AND available_at <= now() LIMIT 20'
  );
  for (const event of rows) {
    try {
      await importTicket(await zammad<Ticket>('tickets/' + event.ticket_id));
      await db.query('UPDATE mail_event SET processed_at = now() WHERE delivery_id = $1', [event.delivery_id]);
    } catch (error) {
      if (error instanceof NotFoundException) {
        await db.query('UPDATE mail_event SET processed_at = now() WHERE delivery_id = $1', [event.delivery_id]);
      } else {
        await db.query(
          "UPDATE mail_event SET available_at = now() + interval '30 seconds' WHERE delivery_id = $1", [event.delivery_id]
        );
        console.error('Ошибка обработки почтового события. Запланирован повтор.');
      }
    }
  }
}

export async function readSource(ref: Reference) {
  const ticket = await zammad<Ticket>('tickets/' + ref.ticket_id);
  if (String(ticket.group_id) !== ref.group_id) throw new NotFoundException();
  const article = await zammad<Article>('ticket_articles/' + ref.article_id);
  if (!isIncoming(article) || String(article.ticket_id) !== ref.ticket_id) throw new NotFoundException();
  return { ticket, article };
}

export async function mailboxReference(actorId: string, sourceId: string, reply = false): Promise<Reference> {
  const { rows: [ref] } = await db.query<Reference>(
    `SELECT a.*, m.address FROM mail_article a JOIN mailbox m USING (group_id)
     JOIN mailbox_grant g USING (group_id) WHERE a.id = $1 AND g.user_id = $2 AND (NOT $3 OR g.can_reply)`,
    [sourceId, actorId, reply]
  );
  if (!ref) throw new NotFoundException();
  return ref;
}

export async function materialReference(actorId: string, sourceId: string, attachmentId?: number): Promise<Reference> {
  const { rows: [ref] } = await db.query<Reference>(
    `SELECT a.*, m.address FROM mail_article a JOIN mailbox m USING (group_id)
     WHERE a.id = $1 AND (EXISTS (SELECT 1 FROM mailbox_grant WHERE group_id = a.group_id AND user_id = $2)
        OR EXISTS (SELECT 1 FROM task WHERE source_id = a.id AND assignee_id = $2
          AND ($3::bigint IS NULL OR $3 = ANY(attachment_ids))))`,
    [sourceId, actorId, attachmentId ?? null]
  );
  if (!ref) throw new NotFoundException();
  return ref;
}

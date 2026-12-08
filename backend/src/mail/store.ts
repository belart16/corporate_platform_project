import { NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { canonicalMessageId, isIncoming, zammad, zammadRequest, type Article, type Ticket } from '../integrations/zammad/client.js';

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

export async function readAttachment(ref: Reference, fileId: number) {
  const { article } = await readSource(ref);
  if (!article.attachments.some(attachment => attachment.id === fileId)) throw new NotFoundException();
  const response = await zammadRequest(`ticket_attachment/${ref.ticket_id}/${ref.article_id}/${fileId}`);
  if (!response.ok) throw new NotFoundException();
  return response;
}

export const mayReplyFromMailbox = `(g.can_reply OR EXISTS (
  SELECT 1 FROM app_user director WHERE director.id = g.user_id AND director.active AND director.permission_director
))`;

export async function mailboxReference(actorId: string, sourceId: string, operation: 'read' | 'reply' | 'assign' = 'read'): Promise<Reference> {
  const { rows: [ref] } = await db.query<Reference>(
    `SELECT a.*, m.address FROM mail_article a JOIN mailbox m USING (group_id)
     JOIN mailbox_access g USING (group_id) WHERE a.id = $1 AND g.user_id = $2 AND g.can_read
     AND ($3 <> 'reply' OR ${mayReplyFromMailbox}) AND ($3 <> 'assign' OR g.can_assign)`,
    [sourceId, actorId, operation]
  );
  if (!ref) throw new NotFoundException();
  return ref;
}

export async function materialReference(actorId: string, sourceId: string, attachmentId?: number) {
  const { rows: [access] } = await db.query<Reference & {
    can_read: boolean; can_reply: boolean; can_assign: boolean; materials: boolean; allowed: string[];
  }>(`WITH materials AS (
      SELECT attachment_ids FROM business_grant WHERE user_id = $1 AND source_id = $2 AND revoked_at IS NULL
      UNION ALL SELECT attachment_ids FROM task WHERE assignee_id = $1 AND source_id = $2
    )
    SELECT a.*, m.address, COALESCE(g.can_read, false) AS can_read, COALESCE(${mayReplyFromMailbox}, false) AS can_reply,
      COALESCE(g.can_assign, false) AS can_assign, EXISTS (SELECT 1 FROM materials) AS materials,
      ARRAY(SELECT DISTINCT unnest(attachment_ids) FROM materials) AS allowed
    FROM mail_article a JOIN mailbox m USING (group_id)
    LEFT JOIN mailbox_access g ON g.group_id = a.group_id AND g.user_id = $1 WHERE a.id = $2`,
    [actorId, sourceId]);
  if (!access || (!access.can_read && (!access.materials ||
    (attachmentId !== undefined && !access.allowed.includes(String(attachmentId)))))) throw new NotFoundException();
  return access;
}

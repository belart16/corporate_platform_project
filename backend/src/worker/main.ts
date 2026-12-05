import { setInterval } from 'node:timers/promises';
import { db } from '../db.js';
import { consumeWebhooks, syncMailbox } from '../mail/store.js';
import { processChatJobs } from '../staff/chat-jobs.js';

async function deliverNotifications() {
  await db.query(
    `WITH pending AS (
       SELECT o.task_id, t.assignee_id FROM task_outbox o JOIN task t ON t.id = o.task_id
       WHERE o.delivered_at IS NULL ORDER BY o.task_id LIMIT 20 FOR UPDATE OF o SKIP LOCKED
     ), delivered AS (
       INSERT INTO notification(task_id, recipient_id) SELECT task_id, assignee_id FROM pending
       ON CONFLICT DO NOTHING
     ) UPDATE task_outbox SET delivered_at = now() WHERE task_id IN (SELECT task_id FROM pending)`
  );
}

let syncAt = 0;
let chatTick: Promise<void> | undefined;
const timer = setInterval(2000);
for await (const _ of timer) {
  chatTick ??= processChatJobs()
    .catch(() => console.error('Подготовка и отзыв Zulip: повтор запланирован'))
    .finally(() => { chatTick = undefined; });
  const reconcile = async () => {
    if (!process.env.ZAMMAD_TOKEN) return;
    await consumeWebhooks();
    if (Date.now() >= syncAt) {
      syncAt = Date.now() + 15_000;
      await syncMailbox();
    }
  };
  const results = await Promise.allSettled([deliverNotifications(), reconcile()]);
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') console.error(['Уведомления', 'Сверка Zammad'][index] + ': повтор запланирован');
  }
}

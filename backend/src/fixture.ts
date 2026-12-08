import { randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';
import { hashPassword } from './auth/crypto.js';
import { db, migrate } from './db.js';
import { history, individual, provision, provisioner, zulip, zulipUserPassword } from './integrations/zulip/client.js';
import { prepareChannelSteward } from './integrations/zulip/channel-steward.js';
import { ensureDirector } from './staff/director.js';

const fixture = JSON.parse(await text(process.stdin)) as { passwords: Record<string, string>; groups: Record<string, number> };
try {
  await migrate();
  for (const [address, group] of Object.entries(fixture.groups)) {
    await db.query('INSERT INTO mailbox (address, group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [address, group]);
  }
  await ensureDirector(fixture.passwords.DIRECTOR);
  await prepareChannelSteward();
  const users = [
    { key: 'A', email: 'person-a@example.test', name: 'Назначающий', technician: false },
    { key: 'B', email: 'person-b@example.test', name: 'Исполнитель', technician: false },
    { key: 'C', email: 'person-c@example.test', name: 'Наблюдатель', technician: false },
    { key: 'TECH', email: 'technician@example.test', name: 'Технический администратор', technician: true },
    { key: 'TEMP', email: 'lifecycle@example.test', name: 'Проверка отключения', technician: false }
  ];
  const testChat: { author?: string; sender?: number; recipient?: number } = {};
  for (const user of users) {
    const { rows } = await db.query<{ id: string; active: boolean }>(
      'SELECT id, active FROM app_user WHERE email = $1', [user.email]
    );
    if (rows[0] && !rows[0].active) continue;
    const id = rows[0]?.id ?? randomUUID();
    if (!rows[0]) {
      await db.query('INSERT INTO app_user (id, email, password_hash, display_name, technician) VALUES ($1, $2, $3, $4, $5)',
        [id, user.email, await hashPassword(fixture.passwords[user.key]), user.name, user.technician]);
    }
    if (!user.technician) {
      const password = zulipUserPassword(user.email);
      const external = await provision(id, user.email, user.name, password, provisioner());
      console.log(`Zulip: ${user.key} → user_id=${external}`);
      if (user.key === 'A') {
        testChat.author = id;
        testChat.sender = external;
      }
      if (user.key === 'B') testChat.recipient = external;
    }
    if (user.key === 'A') {
      await db.query(`INSERT INTO business_grant (user_id, group_id, operation)
        SELECT $1, group_id, operation FROM mailbox CROSS JOIN (VALUES ('mail_read'), ('mail_reply'), ('mail_assign')) AS operations(operation)
        WHERE NOT EXISTS (SELECT 1 FROM business_grant g WHERE g.user_id = $1 AND g.group_id = mailbox.group_id
          AND g.operation = operations.operation AND g.granted_by IS NULL) ON CONFLICT DO NOTHING`, [id]);
    }
  }
  await db.query('INSERT INTO department (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [randomUUID(), 'Тестовое подразделение E00']);
  await db.query(`UPDATE app_user SET department_id = (SELECT id FROM department WHERE name = $1)
    WHERE department_id IS NULL AND active AND email = ANY($2::text[])`,
  ['Тестовое подразделение E00', ['person-a@example.test', 'person-b@example.test', 'person-c@example.test', 'director@example.test']]);
  if (testChat.author && testChat.sender && testChat.recipient) {
    const author = await individual(testChat.author);
    const marker = 'Материалы закрытого чата E00';
    if (!(await history(author, { search: marker })).some(message => message.content.includes(marker))) {
      const upload = new FormData();
      upload.append('file', new Blob(['Синтетическое вложение Zulip.']), 'e00.txt');
      const file = await zulip<{ uri: string }>('user_uploads', author, { method: 'POST', body: upload });
      const channel = 'Материалы E00';
      await zulip('users/me/subscriptions', author, {
        method: 'POST', body: new URLSearchParams({
          subscriptions: JSON.stringify([{ name: channel }]),
          principals: JSON.stringify([testChat.sender, testChat.recipient]), invite_only: 'true'
        })
      });
      const message = await zulip<{ id: number }>('messages', author, {
        method: 'POST', body: new URLSearchParams({
          type: 'stream', to: channel, topic: 'Проверка доступа', content: `${marker}\n[e00.txt](${file.uri})`
        })
      });
      console.log(`Zulip: закрытое сообщение id=${message.id}`);
    }
  }
} finally {
  await db.end();
}

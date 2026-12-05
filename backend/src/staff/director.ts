import { randomUUID } from 'node:crypto';
import { hashPassword } from '../auth/crypto.js';
import { transaction } from '../db.js';

export async function ensureDirector(password: string) {
  if (!password || password.length < 12 || password.length > 256) throw new Error('Требуется локальный пароль директора.');
  const email = 'director@example.test';
  const id = randomUUID();
  const hash = await hashPassword(password);
  await transaction(async client => {
    const inserted = await client.query(`INSERT INTO app_user (id, email, password_hash, display_name, permission_director)
       VALUES ($1, $2, $3, $4, true) ON CONFLICT (email) DO NOTHING`, [id, email, hash, 'Директор']);
    if (!inserted.rowCount) {
      const existing = await client.query('SELECT 1 FROM app_user WHERE email = $1 AND permission_director AND active', [email]);
      if (!existing.rowCount) throw new Error('Адрес директора занят другой или неактивной записью.');
      return;
    }
    await client.query('INSERT INTO staff_chat_job (user_id) VALUES ($1)', [id]);
    await client.query(`INSERT INTO business_grant (user_id, group_id, operation)
      SELECT $1, group_id, operation FROM mailbox CROSS JOIN (VALUES ('mail_read'), ('mail_assign')) AS operations(operation)`, [id]);
  });
}

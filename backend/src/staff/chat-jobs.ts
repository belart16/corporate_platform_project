import { db, transaction } from '../db.js';
import { provision, provisioner, revokeUnlinkedZulip, revokeZulip, zulipUserPassword } from '../integrations/zulip/client.js';

type ChatJob = { id: string; active: boolean; email: string; display_name: string; attempted: boolean; external_id: string | null };

async function loadJob(id: string) {
  return transaction(async client => {
    const { rows: [job] } = await client.query<ChatJob>(
      `SELECT u.id, u.active, u.email, u.display_name, j.attempted, z.external_id
       FROM staff_chat_job j JOIN app_user u ON u.id = j.user_id
       LEFT JOIN zulip_identity z ON z.user_id = u.id
       WHERE u.id = $1 AND j.available_at <= now() FOR UPDATE OF u`, [id]
    );
    if (job?.active && !job.external_id && !job.attempted) {
      await client.query('UPDATE staff_chat_job SET attempted = true WHERE user_id = $1', [id]);
    }
    return job;
  });
}

async function applyJob(job: ChatJob) {
  if (job.active) {
    if (!job.external_id) {
      await provision(job.id, job.email, job.display_name, zulipUserPassword(job.email), provisioner());
    }
    return;
  }
  if (job.external_id) {
    await revokeZulip(job.external_id);
    await db.query("UPDATE zulip_identity SET revoke_pending = false, credential = '' WHERE user_id = $1", [job.id]);
  } else if (job.attempted) {
    await revokeUnlinkedZulip(job.email);
  }
}

async function finishJob(job: ChatJob, failed: boolean) {
  await transaction(async client => {
    const { rows: [user] } = await client.query<{ active: boolean }>(
      'SELECT active FROM app_user WHERE id = $1 FOR UPDATE', [job.id]
    );
    const sameOperation = user.active === job.active;
    if (sameOperation && !failed) {
      await client.query('DELETE FROM staff_chat_job WHERE user_id = $1', [job.id]);
      return;
    }
    // A block during provisioning takes priority over the completed or failed preparation.
    await client.query(
      `UPDATE staff_chat_job SET failed = $2,
       available_at = now() + CASE WHEN $2 THEN interval '30 seconds' ELSE interval '0 seconds' END
       WHERE user_id = $1`, [job.id, sameOperation && failed]
    );
  });
}

export async function processChatJobs() {
  const { rows: [candidate] } = await db.query<{ user_id: string }>(
    'SELECT user_id FROM staff_chat_job WHERE available_at <= now() ORDER BY available_at, user_id LIMIT 1'
  );
  if (!candidate) return;
  const id = candidate.user_id;
  const lock = await db.connect();
  let locked = false;
  let discard = false;
  try {
    const { rows: [result] } = await lock.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(840092, hashtext($1)) AS locked', [id]
    );
    locked = result.locked;
    if (!locked) return;
    const job = await loadJob(id);
    if (!job) return;
    let failed = false;
    try { await applyJob(job); }
    catch {
      failed = true;
      console.error(job.active ? 'Не удалось подготовить доступ к Zulip.' : 'Не удалось отозвать доступ к Zulip.');
    }
    await finishJob(job, failed);
  } finally {
    try {
      if (locked) await lock.query('SELECT pg_advisory_unlock(840092, hashtext($1))', [id]);
    } catch (error) {
      discard = true;
      throw error;
    } finally {
      lock.release(discard);
    }
  }
}

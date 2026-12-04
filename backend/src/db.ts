import { readFile, readdir } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';

export const db = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
db.on('error', () => console.error('Соединение с PostgreSQL потеряно.'));

export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate(): Promise<void> {
  const directory = new URL('../migrations/', import.meta.url);
  const names = (await readdir(directory)).filter(name => /^\d{3}-.*\.sql$/.test(name)).sort();
  await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(840091)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migration (name text PRIMARY KEY)');
    for (const name of names) {
      const applied = await client.query('SELECT 1 FROM schema_migration WHERE name = $1', [name]);
      if (applied.rowCount) continue;
      await client.query(await readFile(new URL(name, directory), 'utf8'));
      await client.query('INSERT INTO schema_migration (name) VALUES ($1)', [name]);
    }
  });
}

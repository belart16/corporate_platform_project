import { text } from 'node:stream/consumers';
import { db, migrate } from './db.js';
import { ensureDirector } from './staff/director.js';

try {
  await migrate();
  await ensureDirector((await text(process.stdin)).trim());
  console.log('Синтетическая запись director@example.test готова.');
} finally {
  await db.end();
}

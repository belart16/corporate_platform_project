import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

const settings = parseEnv(readFileSync('.env.integration', 'utf8'));
const origin = process.env.E00_ORIGIN ?? 'http://localhost:15173';
const compose = ['--context', 'desktop-linux', 'compose', '-p', 'corp-e00',
  '--env-file', '.env', '--env-file', '.env.integration', '--env-file', '.env.runtime',
  '-f', 'compose.yaml', '-f', 'compose.real.yaml'];
const docker = (...args) => execFileSync('docker', [...compose, ...args], { stdio: 'inherit' });

async function login(letter) {
  const response = await fetch(origin + '/api/v1/auth/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `person-${letter.toLowerCase()}@example.test`, password: settings[`E00_PERSON_${letter}_PASSWORD`] })
  });
  assert.equal(response.status, 201);
  return { id: (await response.json()).id, cookie: response.headers.getSetCookie()[0].split(';')[0] };
}

const a = await login('A');
const b = await login('B');
const letters = await (await fetch(origin + '/api/v1/mail/articles', { headers: { Cookie: a.cookie } })).json();
const mail = letters.find(letter => letter.mailbox === 'info@example.test');
assert.ok(mail);
const notices = async task => (await (await fetch(origin + '/api/v1/notifications', {
  headers: { Cookie: b.cookie }
})).json()).filter(entry => entry.task_id === task).length;

let task;
docker('stop', 'worker');
try {
  const response = await fetch(origin + '/api/v1/tasks', {
    method: 'POST', headers: {
      Origin: origin, Cookie: a.cookie, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID()
    },
    body: JSON.stringify({
      sourceId: mail.id, assigneeId: b.id, instruction: 'Проверка восстановления worker E00',
      dueAt: new Date(Date.now() + 86_400_000).toISOString(), attachmentIds: []
    })
  });
  assert.equal(response.status, 201);
  task = (await response.json()).id;
  assert.equal(await notices(task), 0);
} finally {
  docker('up', '-d', '--wait', 'worker');
}
for (let retry = 0; retry < 20 && !await notices(task); retry++) await delay(500);
assert.equal(await notices(task), 1);
await delay(2500);
assert.equal(await notices(task), 1);
console.log(`PASS T-013: worker восстановил доставку из outbox, task=${task}, уведомлений=1`);

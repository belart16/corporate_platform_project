import assert from 'node:assert/strict';

export const origin = process.env.E00_ORIGIN ?? 'http://localhost:15173';
for (const path of ['/health/live', '/health/ready']) {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200, path);
  assert.deepEqual(await response.json(), { status: 'ok' });
}
const frontend = await fetch(origin, { signal: AbortSignal.timeout(5000) });
assert.equal(frontend.status, 200);
assert.match(await frontend.text(), /lang="ru"/);
console.log('PASS T-001 smoke: liveness, PostgreSQL migrations, frontend');

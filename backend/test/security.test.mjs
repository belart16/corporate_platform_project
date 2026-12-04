import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';

process.env.PLATFORM_KEY = randomBytes(32).toString('hex');
const { hashPassword, verifyPassword, seal, unseal } = await import('../dist/auth/crypto.js');

test('Argon2id distinguishes passwords and generates a new salt', async () => {
  const hash = await hashPassword('a synthetic test password');
  assert.notEqual(hash, await hashPassword('a synthetic test password'));
  assert.equal(await verifyPassword('a synthetic test password', hash), true);
  assert.equal(await verifyPassword('a wrong password', hash), false);
});

test('Zulip credentials are authenticated against the platform identity', () => {
  const credential = seal('synthetic token', 'user A');
  assert.equal(unseal(credential, 'user A'), 'synthetic token');
  assert.throws(() => unseal(credential, 'user B'));
  assert.throws(() => unseal(credential + 'broken', 'user A'));
});

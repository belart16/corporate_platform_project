import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';

process.env.PLATFORM_KEY = randomBytes(32).toString('hex');
const { hashPassword, verifyPassword, seal, unseal } = await import('../dist/auth/crypto.js');
const { requireOrigin } = await import('../dist/auth/session.js');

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

test('CSRF permits both loopback addresses on the configured HTTP port', (t) => {
  const originalOrigin = process.env.PUBLIC_ORIGIN;
  t.after(() => {
    if (originalOrigin === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = originalOrigin;
  });
  for (const [canonical, alias] of [['localhost', '127.0.0.1'], ['127.0.0.1', 'localhost']]) {
    const port = 15173;
    const configured = `http://${canonical}:${port}`;
    const host = `${alias}:${port}`;
    const origin = `http://${host}`;
    process.env.PUBLIC_ORIGIN = configured;
    assert.doesNotThrow(() => requireOrigin({ headers: { origin: configured, host: `${canonical}:${port}` } }));
    assert.doesNotThrow(() => requireOrigin({ headers: { origin, host } }));
    for (const headers of [
      { origin, host: `${canonical}:${port}` },
      { origin: `http://${alias}:15174`, host: `${alias}:15174` },
      { origin: `http://${alias}.example.test:${port}`, host },
      { origin: `https://${host}`, host },
      { host }
    ]) {
      assert.throws(() => requireOrigin({ headers }), { status: 403 });
    }
    process.env.PUBLIC_ORIGIN = `https://${canonical}:${port}`;
    assert.throws(() => requireOrigin({ headers: { origin: `https://${host}`, host } }), { status: 403 });
  }
});

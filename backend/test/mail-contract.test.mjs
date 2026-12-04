import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { canonicalMessageId, isIncoming } from '../dist/integrations/zammad/client.js';
import { signedBody } from '../dist/mail/webhook.js';

test('only non-internal customer email enters the work queue', () => {
  const article = { type: 'email', sender: 'Customer', internal: false };
  assert.equal(isIncoming(article), true);
  assert.equal(isIncoming({ ...article, internal: true }), false);
  assert.equal(isIncoming({ ...article, sender: 'Agent' }), false);
  assert.equal(isIncoming({ ...article, type: 'note' }), false);
});

test('Message-ID correlation accepts one well-formed identifier', () => {
  assert.equal(canonicalMessageId(' <first@example.test> '), 'first@example.test');
  assert.equal(canonicalMessageId('first@example.test'), 'first@example.test');
  assert.equal(canonicalMessageId('first@example.test second@example.test'), null);
});

test('webhook signature covers the original bytes', () => {
  const body = Buffer.from('{"ticket": { "id": 42 }}');
  const secret = 'fixture';
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(signedBody(body, signature, secret), true);
  assert.equal(signedBody(Buffer.from('{"ticket":{"id":42}}'), signature, secret), false);
  assert.equal(signedBody(body, 'sha256=bad', secret), false);
});

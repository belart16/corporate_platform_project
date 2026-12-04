import { createHmac, timingSafeEqual } from 'node:crypto';

export function signedBody(body: Buffer, signature: string, secret: string): boolean {
  if (!secret || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

import { argon2, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(argon2);
const digest = (message: string, nonce: Buffer) => derive('argon2id', {
  message, nonce, parallelism: 1, memory: 65536, passes: 3, tagLength: 32
});

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + (await digest(password, salt)).toString('hex');
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!/^[a-f0-9]{32}:[a-f0-9]{64}$/.test(hash)) return false;
  const [salt, expected] = hash.split(':');
  return timingSafeEqual(await digest(password, Buffer.from(salt, 'hex')), Buffer.from(expected, 'hex'));
}

function key() {
  const hex = process.env.PLATFORM_KEY ?? '';
  if (!/^[a-f0-9]{64}$/i.test(hex)) throw new Error('PLATFORM_KEY должен содержать 32 байта в hex.');
  return Buffer.from(hex, 'hex');
}

export function seal(value: string, owner: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  cipher.setAAD(Buffer.from(owner));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
}

export function unseal(value: string, owner: string): string {
  const buffer = Buffer.from(value, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', key(), buffer.subarray(0, 12));
  cipher.setAAD(Buffer.from(owner));
  cipher.setAuthTag(buffer.subarray(12, 28));
  return Buffer.concat([cipher.update(buffer.subarray(28)), cipher.final()]).toString('utf8');
}

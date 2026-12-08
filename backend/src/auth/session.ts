import {
  BadRequestException, ForbiddenException, HttpException, UnauthorizedException
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PoolClient } from 'pg';
import { db, transaction } from '../db.js';
import { fields, requestOrigin, text } from '../http.js';
import { verifyPassword } from './crypto.js';

type User = { id: string; email: string; display_name: string; technician: boolean; permission_director: boolean };
type SessionUser = User & { session_expires_at: Date };
const maxAge = 8 * 60 * 60;
const attempts = new Map<string, { count: number; until: number }>();
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const origin = () => process.env.PUBLIC_ORIGIN ?? 'http://localhost:15173';
const cookieName = () => origin().startsWith('https:') ? '__Host-e00_session' : 'e00_session';
const dummyHash = randomBytes(16).toString('hex') + ':' + randomBytes(32).toString('hex');

function token(request: IncomingMessage) {
  const prefix = cookieName() + '=';
  return request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(prefix))
    ?.slice(prefix.length) ?? '';
}

export function requireOrigin(request: IncomingMessage) {
  const configuredOrigin = origin();
  const supplied = requestOrigin(request);
  if (supplied === configuredOrigin) return;

  const loopback = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.exec(configuredOrigin);
  if (loopback) {
    const alias = loopback[1] === 'localhost' ? '127.0.0.1' : 'localhost';
    const host = alias + (loopback[2] ?? '');
    if (supplied === `http://${host}` && request.headers.host === host) return;
  }
  throw new ForbiddenException('Недопустимый источник запроса');
}

export async function currentUser(request: IncomingMessage, sql: typeof db | PoolClient = db): Promise<SessionUser> {
  if (request.method !== 'GET' && request.method !== 'HEAD') requireOrigin(request);
  const value = token(request);
  if (!/^[0-9a-f]{64}$/.test(value)) throw new UnauthorizedException('Войдите в платформу');
  const { rows } = await sql.query<SessionUser>(
    `SELECT u.id, u.email, u.display_name, u.technician, u.permission_director, s.expires_at AS session_expires_at
     FROM app_session s JOIN app_user u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [hash(value)]
  );
  if (!rows[0]) throw new UnauthorizedException('Войдите в платформу');
  return rows[0];
}

export async function requireTechnician(request: IncomingMessage): Promise<void> {
  if (!(await currentUser(request)).technician) throw new ForbiddenException();
}

export async function canCreateStandaloneTask(user: Pick<User, 'id' | 'technician' | 'permission_director'>, sql: typeof db | PoolClient = db) {
  return !user.technician && (user.permission_director || Boolean((await sql.query(
    "SELECT 1 FROM business_grant WHERE user_id = $1 AND operation = 'task_create' AND revoked_at IS NULL LIMIT 1", [user.id]
  )).rowCount));
}

export async function profile({ id, email, display_name, session_expires_at, technician, permission_director }: SessionUser) {
  const canManage = !technician && (permission_director || Boolean((await db.query(
    'SELECT 1 FROM permission_delegation WHERE user_id = $1 AND revoked_at IS NULL LIMIT 1', [id]
  )).rowCount));
  return { id, email, display_name, session_expires_at, can_manage_staff: technician, can_manage_permissions: canManage,
    can_create_tasks: await canCreateStandaloneTask({ id, technician, permission_director }) };
}

function setCookie(response: ServerResponse, value: string, age: number) {
  const secure = origin().startsWith('https:') ? '; Secure' : '';
  response.setHeader('Set-Cookie', `${cookieName()}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict${secure}`);
}

export async function login(request: IncomingMessage, response: ServerResponse, body: unknown) {
  requireOrigin(request);
  const data = fields(body, ['email', 'password']);
  const email = text(data.email, 254).trim().toLowerCase();
  const password = text(data.password, 256);
  if (!email.endsWith('@example.test')) throw new BadRequestException('Используйте тестовую учётную запись');
  const address = request.socket.remoteAddress ?? '';
  const now = Date.now();
  for (const [address, entry] of attempts) {
    if (entry.until <= now) attempts.delete(address);
  }
  const entry = attempts.get(address) ?? { count: 0, until: now + 60_000 };
  if (++entry.count > 30) throw new HttpException('Повторите вход через минуту', 429);
  attempts.set(address, entry);
  const { rows: [user] } = await db.query<User & { password_hash: string; active: boolean }>(
    'SELECT * FROM app_user WHERE email = $1', [email]
  );
  if (!await verifyPassword(password, user?.password_hash ?? dummyHash) || !user?.active) {
    throw new UnauthorizedException('Неверный адрес или пароль');
  }
  const session = randomBytes(32).toString('hex');
  const created = await transaction(async client => {
    const active = await client.query('SELECT 1 FROM app_user WHERE id = $1 AND active FOR UPDATE', [user.id]);
    if (!active.rowCount) throw new UnauthorizedException('Неверный адрес или пароль');
    const { rows: [row] } = await client.query<Pick<SessionUser, 'session_expires_at'>>(
      `WITH replaced_session AS (DELETE FROM app_session WHERE token_hash = $4)
       INSERT INTO app_session (token_hash, user_id, expires_at) VALUES ($1, $2, now() + $3 * interval '1 second')
       RETURNING expires_at AS session_expires_at`,
      [hash(session), user.id, maxAge, hash(token(request))]
    );
    return row;
  });
  setCookie(response, session, maxAge);
  return profile({ ...user, ...created });
}

export async function logout(request: IncomingMessage, response: ServerResponse) {
  requireOrigin(request);
  await db.query('DELETE FROM app_session WHERE token_hash = $1', [hash(token(request))]);
  setCookie(response, '', 0);
  return { status: 'ok' };
}

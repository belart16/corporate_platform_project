import { BadRequestException, PayloadTooLargeException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    throw new BadRequestException('Неверные поля запроса');
  }
  return value as Record<string, unknown>;
}

export function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max || !value.trim() || value.includes('\0')) {
    throw new BadRequestException('Неверное текстовое поле');
  }
  return value;
}

export function numberId(value: unknown): number {
  if ((typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) ||
      !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw new BadRequestException('Неверный идентификатор');
  }
  return Number(value);
}

export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException('Неверный идентификатор');
  }
  return value.toLowerCase();
}

export async function fetchUpstream(origin: string, path: string, init: RequestInit = {}) {
  try {
    return await fetch(origin + path, { ...init, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(75_000) });
  } catch {
    throw new ServiceUnavailableException('Интеграция временно недоступна');
  }
}

const attachmentLimit = 5 * 1024 * 1024;
export const chatAttachmentLimit = 100 * 1024 * 1024;
export const chatTransferTimeout = 300_000;
export const attachmentTempPath = () => join(tmpdir(), `corp-chat-${randomUUID()}`);

export function safeAttachmentName(value: string) {
  return value.normalize('NFC').replace(/[^\p{L}\p{M}\p{N} ._-]/gu, '_').trim().replace(/^\.+/, '').slice(0, 120)
    .replace(/\p{Surrogate}/gu, '');
}

export async function download(response: Response, target: ServerResponse, authorize: () => Promise<void>, filename?: string) {
  if (!response.body || Number(response.headers.get('content-length')) > attachmentLimit) {
    throw new BadRequestException('Размер файла превышает 5 МиБ');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > attachmentLimit) throw new BadRequestException('Размер файла превышает 5 МиБ');
    chunks.push(Buffer.from(chunk));
  }
  await authorize();
  target.writeHead(200, attachmentHeaders(filename));
  target.end(Buffer.concat(chunks));
}

export function attachmentHeaders(filename?: string) {
  return {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': filename ? `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` : 'attachment',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store'
  };
}

export async function downloadChatFile(response: Response, target: ServerResponse, authorize: () => Promise<void>, filename: string) {
  const { body } = response;
  const tooLarge = () => new PayloadTooLargeException('Размер файла превышает 100 МиБ');
  if (!body) throw new ServiceUnavailableException('Интеграция не вернула файл');
  if (Number(response.headers.get('content-length')) > chatAttachmentLimit) {
    await body.cancel();
    throw tooLarge();
  }
  const path = attachmentTempPath();
  const cancel = new AbortController();
  const disconnected = () => cancel.abort();
  target.once('close', disconnected);
  let bytes = 0;
  const bounded = new Transform({ transform(chunk: Buffer, _encoding, done) {
    bytes += chunk.length;
    if (bytes > chatAttachmentLimit) return done(tooLarge());
    done(null, chunk);
  } });
  try {
    await pipeline(Readable.from(body), bounded, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: cancel.signal });
    await authorize();
    if (target.destroyed) return;
    target.writeHead(200, { ...attachmentHeaders(filename), 'Content-Length': bytes });
    await pipeline(createReadStream(path), target, { signal: cancel.signal });
  } catch (error) {
    if (!target.destroyed) throw error;
  } finally {
    target.off('close', disconnected);
    await rm(path, { force: true });
  }
}

export function requestOrigin(request: IncomingMessage) {
  return request.headers.origin;
}

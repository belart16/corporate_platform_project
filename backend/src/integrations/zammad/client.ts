import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { fetchUpstream } from '../../http.js';

export type Ticket = { id: number; group_id: number; title: string; number: string };
export type Article = {
  id: number; ticket_id: number; type: string; sender: string; from: string; to: string;
  internal: boolean; message_id: string | null; subject: string; body: string; created_at?: string;
  attachments: { id: number; filename: string; size: number }[];
};

export async function zammadRequest(path: string, init: RequestInit = {}) {
  const origin = process.env.ZAMMAD_ORIGIN;
  const token = process.env.ZAMMAD_TOKEN;
  if (!origin || !token) throw new ServiceUnavailableException('Zammad не настроен');
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Token token=' + token);
  headers.set('Accept', 'application/json');
  return fetchUpstream(origin, '/api/v1/' + path, { ...init, headers });
}

export async function zammad<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await zammadRequest(path, init);
  if (response.status === 403 || response.status === 404) throw new NotFoundException();
  if (response.status >= 500 || response.status === 401) throw new ServiceUnavailableException('Zammad недоступен');
  if (!response.ok) throw new BadRequestException('Zammad отклонил запрос');
  return await response.json() as T;
}

export function isIncoming(article: Article) {
  return article.type === 'email' && article.sender === 'Customer' && article.internal === false;
}

export function canonicalMessageId(value: string | null) {
  const raw = value?.trim() ?? '';
  const candidate = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw;
  return /^[^<>\s@]+@[^<>\s@]+$/.test(candidate) && candidate.length <= 998 ? candidate : null;
}

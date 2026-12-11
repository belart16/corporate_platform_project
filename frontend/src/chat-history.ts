import { useEffect, useRef, useState } from 'react';

export type Conversation = { key: string; participants: string[]; other_participants: string[] };
export type MessageActivity = { id: number; starred: boolean; reactions: { code: string; count: number; selected: boolean }[] };
export type Message = MessageActivity & { sender_id: number; sender: string; content: string; topic: string; channel_id: number | null;
  is_own: boolean; timestamp: number | null; unread: boolean; files: number[];
  file_names?: string[]; conversation: Conversation | null };
export type Request = <T>(path: string, method?: string, data?: unknown, key?: string) => Promise<T>;

export const timeLabel = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
export const dayLabel = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });

export function messageDate({ timestamp }: Message) {
  if (timestamp == null) return;
  const date = new Date(timestamp * 1000);
  if (!Number.isNaN(date.getTime())) return date;
}

export function merge(left: Message[], right: Message[]) {
  return [...new Map([...left, ...right].map(message => [message.id, message])).values()].sort((a, b) => a.id - b.id);
}

export function messageUrl(path: string, params: Record<string, string | number | undefined>) {
  const query = new URLSearchParams();
  for (const [field, value] of Object.entries(params)) if (value !== undefined) query.set(field, String(value));
  return query.size ? path + '?' + query : path;
}

const empty: Message[] = [];

export function useMessagePage(url: string | undefined, request: Request, fail: (error: unknown) => void, refresh = 0, access = 0, offline = false) {
  const [page, setPage] = useState<{ url: string; access: number; items: Message[]; oldest: boolean; newest: boolean }>();
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const paging = useRef<number>(undefined);

  useEffect(() => {
    const version = ++revision.current;
    if (!url) { setPage(undefined); setBusy(false); return; }
    if (offline) { setBusy(false); return; }
    setBusy(true);
    void request<Message[]>(url).then(items => {
      if (version === revision.current) {
        setPage(previous => previous?.url === url && previous.access === access
          ? { ...previous, items: merge(previous.items, items) }
          : { url, access, items, oldest: !items.length, newest: !new URL(url, location.origin).searchParams.has('around') });
      }
    }).catch(error => {
      if (version === revision.current) { setPage(undefined); fail(error); }
    }).finally(() => { if (version === revision.current) setBusy(false); });
    return () => { revision.current++; };
  }, [url, request, fail, refresh, access, offline]);

  const current = page?.url === url && page?.access === access ? page : undefined;
  const items = current?.items ?? empty;
  async function extend(direction: 'before' | 'after') {
    if (!url || !current || !items.length || busy || offline || paging.current === revision.current ||
        (direction === 'before' ? current.oldest : current.newest)) return false;
    const version = revision.current;
    paging.current = version;
    const query = new URL(url, location.origin);
    query.searchParams.delete('around');
    query.searchParams.set(direction, String(direction === 'before' ? items[0].id : items.at(-1)!.id));
    setBusy(true);
    try {
      const previous = await request<Message[]>(query.pathname + query.search);
      if (version === revision.current) {
        setPage({ ...current, items: merge(items, previous),
          oldest: direction === 'before' ? !previous.length : current.oldest,
          newest: direction === 'after' ? !previous.length : current.newest });
        return Boolean(previous.length);
      }
    } catch (error) {
      if (version === revision.current) fail(error);
    } finally {
      if (paging.current === version) paging.current = undefined;
      if (version === revision.current) setBusy(false);
    }
    return false;
  }
  return { items, busy, older: () => extend('before'), newer: () => extend('after'), loaded: Boolean(current),
    hasOlder: Boolean(!offline && items.length && !current?.oldest), hasNewer: Boolean(!offline && items.length && !current?.newest),
    latest: current?.newest ?? false };
}

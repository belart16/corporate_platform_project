import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ChannelManagement } from './channel-management';
import { dayLabel, merge, messageDate, messageUrl, timeLabel, useMessagePage, type Message, type Request } from './chat-history';
import { ChannelEntry, DirectEntry, PinButton, chatKey, conversationTitle, isGroup, pinKey, topicKey,
  type Channel, type ChatTarget, type DirectChat, type TopicUnread } from './chat-list';
import { Avatar, Badge, Feedback, Icon } from './ui';
import './fjord-chat.css';

type Person = { id: string; display_name: string; chat_ready: boolean; director: boolean };
type PendingMessage = { payload: string; files: File[]; key: string };
type Draft = { content: string; files: File[]; pending?: PendingMessage; anchor?: number };
const api = '/api/v1';
const maxAttachments = 5;
const mebibyte = 1024 * 1024;
const maxAttachmentBytes = 100 * mebibyte;
const fileSizeFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

const fileLimits = 'До 5 файлов, всего до 100 МиБ. PDF, DOCX, XLSX, PPTX, TXT и MD.';
const narrowScreen = '(width < 48rem)';

function attachmentIssue(files: File[]) {
  if (files.length > maxAttachments) return 'Приложите не более пяти файлов.';
  if (files.reduce((size, file) => size + file.size, 0) > maxAttachmentBytes) return 'Вложения вместе превышают 100 МиБ.';
}

function messageRequest(form: HTMLFormElement, target: object, prior: PendingMessage | null, files: File[]) {
  const content = (form.elements.namedItem('content') as HTMLTextAreaElement).value;
  if (!files.length && !content.trim()) return { notice: 'Введите сообщение или прикрепите файл.' };
  const issue = attachmentIssue(files);
  if (issue) return { notice: issue };
  const data = { ...target, content: content.trim() ? content : '' };
  const payload = JSON.stringify(files.length ? { ...data, filenames: files.map(file => file.name) } : data);
  const pending = prior?.payload === payload && files.length === prior.files.length && files.every((file, i) => file === prior.files[i])
    ? prior : { payload, files, key: crypto.randomUUID() };
  if (!files.length) return { path: '/messages', body: data, pending };
  const body = new FormData();
  for (const file of files) body.append('file', file, 'upload');
  body.set('payload', payload);
  return { path: '/messages/with-file', body, pending };
}

function AttachmentField({ disabled, files, change }: { disabled: boolean; files: File[]; change: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const issue = attachmentIssue(files);
  return <>
    <button className="secondary icon-button chat-attach" type="button" disabled={disabled} onClick={() => input.current?.click()}
      aria-label="Добавить файлы" aria-describedby="chat-file-limits" title={fileLimits}><Icon name="clip" /></button>
    <input ref={input} aria-label="Файлы" type="file" multiple accept=".pdf,.docx,.xlsx,.pptx,.txt,.md" hidden disabled={disabled}
      onChange={event => {
        change([...files, ...Array.from(event.currentTarget.files ?? [])]);
        event.currentTarget.value = '';
      }} />
    <small id="chat-file-limits" className={files.length ? undefined : 'sr-only'}>{fileLimits}</small>
    {files.length > 0 && <ul className="selected-attachments" aria-label="Выбранные файлы">
      {files.map((file, index) => <li key={`${index}:${file.name}`}>
        <div><span>{file.name}</span>
          <small>{file.size >= mebibyte ? `${fileSizeFormat.format(file.size / mebibyte)} МиБ` : `${fileSizeFormat.format(file.size / 1024)} КиБ`}
            {file.size > maxAttachmentBytes && ', превышен лимит'}</small>
        </div>
        <button className="secondary" type="button" disabled={disabled} aria-label={`Удалить ${file.name}`}
          onClick={() => change(files.filter((_, position) => position !== index))}>Удалить</button>
      </li>)}
    </ul>}
    {issue && <small className="chat-composer-status" role="status">{issue}</small>}
  </>;
}

type SearchPosition = { id: number; top: number };

function ChatMessages({ messages, channels, focus, open, read, page, returnPosition, children }: { messages: Message[];
  channels: Channel[]; focus?: number; open?: (message: Message, top: number) => void;
  read?: (ids: number[]) => void; page?: ReturnType<typeof useMessagePage>;
  returnPosition?: SearchPosition; children?: React.ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLDivElement>(null);
  const nearEnd = useRef(true);
  const restored = useRef(false);
  const olderAnchor = useRef<{ row: HTMLElement; offset: number }>(null);
  const hasFocus = messages.some(message => message.id === focus);
  const latest = messages.at(-1)?.id;
  const oldest = messages[0]?.id;
  const historyLoaded = page?.loaded;
  useLayoutEffect(() => {
    const pane = list.current;
    const anchor = olderAnchor.current;
    if (!pane || !anchor || !pane.contains(anchor.row)) return;
    pane.scrollTop += anchor.row.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.offset;
    olderAnchor.current = null;
  }, [oldest]);
  useLayoutEffect(() => {
    if (!open && focus === undefined && list.current && nearEnd.current) list.current.scrollTop = list.current.scrollHeight;
  }, [latest, historyLoaded, Boolean(open), focus]);
  useLayoutEffect(() => {
    const pane = list.current;
    if (pane && focused.current) {
      focused.current.focus({ preventScroll: true });
      pane.scrollTop += focused.current.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 3;
    }
  }, [focus, hasFocus]);
  useLayoutEffect(() => {
    const pane = list.current;
    if (!pane || !returnPosition || restored.current || !messages.length) return;
    restored.current = true;
    pane.scrollTop = returnPosition.top;
    pane.querySelector<HTMLButtonElement>(`[data-message-id="${returnPosition.id}"] button`)?.focus({ preventScroll: true });
  }, [returnPosition, messages.length]);
  useEffect(() => {
    const pane = list.current;
    if (!pane || !read) return;
    const pending = new Set<number>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = Number((entry.target as HTMLElement).dataset.messageId);
        if (entry.isIntersecting && entry.intersectionRect.height > 0) pending.add(id);
        else pending.delete(id);
      }
      reportVisible();
    }, { root: pane });
    function reportVisible() {
      if (read && !document.hidden && pending.size) read([...pending]);
    }
    pane.querySelectorAll('[data-unread]').forEach(row => observer.observe(row));
    document.addEventListener('visibilitychange', reportVisible);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', reportVisible); };
  }, [messages, read]);
  function rememberVisibleRow(pane: HTMLDivElement) {
    const top = pane.getBoundingClientRect().top;
    const row = Array.from(pane.querySelectorAll<HTMLElement>('[data-message-id]'))
      .find(row => row.getBoundingClientRect().bottom > top);
    if (row) olderAnchor.current = { row, offset: row.getBoundingClientRect().top - top };
  }
  return <div className="chat-history pane-scroll" ref={list} tabIndex={0} role="region" aria-label="История сообщений" onScroll={event => {
    const pane = event.currentTarget;
    nearEnd.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
    if (olderAnchor.current) rememberVisibleRow(pane);
  }}>
    {children}
    {page?.hasOlder && <button className="secondary" type="button" disabled={page.busy} onClick={async () => {
      if (list.current) rememberVisibleRow(list.current);
      if (!await page.older()) olderAnchor.current = null;
    }}>Загрузить предыдущие</button>}
    {!!messages.length && <ul className="message-list" aria-label="Сообщения">{messages.map((message, index) => {
      const date = messageDate(message);
      const day = date && dayLabel.format(date);
      const previous = index > 0 ? messageDate(messages[index - 1]) : undefined;
      const channel = open ? channels.find(item => item.id === message.channel_id) : undefined;
      const grouped = !open && !!previous && dayLabel.format(previous) === day && messages[index - 1].sender_id === message.sender_id;
      return <li key={message.id} className={'message-item' + (message.is_own ? ' message-own' : '') + (grouped ? ' message-grouped' : '')}>
        {day && (!previous || dayLabel.format(previous) !== day) &&
          <div className="chat-day"><time dateTime={date!.toISOString()}>{day}</time></div>}
        <div className="message-row" data-message-id={message.id} data-unread={message.unread && !message.is_own || undefined}
          ref={message.id === focus ? focused : undefined}
          tabIndex={message.id === focus ? -1 : undefined}>
          {!message.is_own && <Avatar name={message.sender} />}
          <div className="message-bubble">
            {!message.is_own && !grouped && <strong className="message-author">{message.sender}</strong>}
            {open && message.conversation && <span className="meta">{conversationTitle(message.conversation)}</span>}
            {channel && <span className="meta">{channel.name} <span className="chat-message-topic">{message.topic || 'Общий чат'}</span></span>}
            {message.content.trim() && <p className="content">{message.content}</p>}
            {message.files.map(file => <a key={file} href={`${api}/messages/${message.id}/files/${file}`}>
              {message.file_names?.[file - 1] ?? `Скачать вложение ${file}`}
            </a>)}
            {date && <time className="message-time" dateTime={date.toISOString()}>{timeLabel.format(date)}</time>}
            {open && <div className="actions"><button className="secondary" type="button"
              onClick={() => open(message, list.current?.scrollTop ?? 0)}>Открыть сообщение</button></div>}
          </div>
        </div>
      </li>;
    })}</ul>}
  </div>;
}

function Composer({ target, people, userId, request, fail, clearError, onSent, setSending, initialDraft, saveDraft }: {
  target: ChatTarget; people: Person[]; userId: string; request: Request;
  fail: (error: unknown) => void; clearError: () => void;
  onSent: (id: number, topic?: string) => Promise<void>; setSending: (sending: boolean) => void;
  initialDraft?: Draft; saveDraft: (draft: Draft) => void;
}) {
  const [files, setFiles] = useState<File[]>(initialDraft?.files ?? []);
  const [content, setContent] = useState(initialDraft?.content ?? '');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<PendingMessage>(initialDraft?.pending ?? null);
  const available = target.kind === 'new' ? people.filter(person => person.chat_ready && person.id !== userId) : [];

  function rememberDraft(content: string, files: File[]) {
    saveDraft({ content, files, pending: pending.current ?? undefined, anchor: target.kind === 'direct' ? target.anchor : undefined });
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const formData = new FormData(form);
    const recipientIds = formData.getAll('recipient');
    const topic = target.kind === 'channel' ? target.topic ?? String(formData.get('topic') ?? '').trim() : undefined;
    if (target.kind === 'new' && !recipientIds.length) { setNotice('Выберите хотя бы одного получателя.'); return; }
    if (target.kind === 'channel' && target.create && !topic) { setNotice('Укажите название темы.'); return; }
    const destination = target.kind === 'direct' ? { replyTo: target.anchor } :
      target.kind === 'channel' ? { channelId: target.id, topic } : { recipientIds };
    const submission = messageRequest(form, destination, pending.current, files);
    if (submission.notice !== undefined) { setNotice(submission.notice); return; }
    pending.current = submission.pending;
    rememberDraft(content, files);
    setBusy(true);
    setSending(true);
    setNotice('');
    clearError();
    try {
      const delivery = await request<{ id: number }>(submission.path, 'POST', submission.body, submission.pending.key);
      form.reset();
      setFiles([]);
      setContent('');
      saveDraft({ content: '', files: [] });
      pending.current = null;
      setNotice('Сообщение отправлено.');
      await onSent(delivery.id, topic);
    } catch (error) { fail(error); }
    finally { setBusy(false); setSending(false); }
  }

  return <form className="fjord-composer" onSubmit={send}>
    {target.kind === 'new' && <fieldset className="chat-composer-status" disabled={busy}>
      <legend>Получатели</legend>
      {available.map(person => <label className="check" key={person.id}>
        <input type="checkbox" name="recipient" value={person.id} />{person.display_name}
      </label>)}
      {!available.length && <p>Нет доступных получателей.</p>}
    </fieldset>}
    {target.kind === 'channel' && target.create && <label className="chat-composer-status">
      Название темы<input name="topic" maxLength={60} disabled={busy} required />
    </label>}
    <div className="chat-composer-main">
      <AttachmentField disabled={busy} files={files} change={items => {
        setFiles(items); rememberDraft(content, items); setNotice('');
      }} />
      <textarea rows={1} name="content" maxLength={4000} disabled={busy} aria-label="Сообщение" placeholder="Сообщение…"
        value={content} onChange={event => { setContent(event.target.value); rememberDraft(event.target.value, files); }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 ||
              matchMedia(`${narrowScreen}, (pointer: coarse)`).matches) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      <button className="icon-button chat-send" type="submit" disabled={busy || (target.kind === 'new' && !available.length)}
        aria-label="Отправить сообщение" title="Отправить сообщение"><Icon name="send" /></button>
    </div>
    {notice && <small className="chat-composer-status" role="status">{notice}</small>}
  </form>;
}


type Unread = { direct: Record<string, number>; channels: { id: number; topics: TopicUnread[] }[] };
type Selection = { kind: 'direct'; anchor: number } | { kind: 'channel'; id: number; topic: string };
const filters = [['all', 'Все'], ['personal', 'Личные'], ['group', 'Группы'], ['channel', 'Каналы']] as const;
type Filter = typeof filters[number][0];

function preference<T>(key: string) {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null; }
  catch { return null; }
}

function savePreference(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { /* The current session keeps working when browser storage is unavailable. */ }
}

function accessDenied(error: unknown) {
  return typeof error === 'object' && error && 'status' in error && (error.status === 403 || error.status === 404);
}

export function Chats({ people, userId, request, fail, clearError }: {
  people: Person[]; userId: string; request: Request; fail: (error: unknown) => void; clearError: () => void;
}) {
  const selectionKey = 'platform:open-chat:' + userId;
  const pinsKey = 'platform:pinned-chats:' + userId;
  const [pins, setPins] = useState<string[]>(() => {
    const stored = preference<unknown>(pinsKey);
    return Array.isArray(stored) ? stored.filter(key => typeof key === 'string') : [];
  });
  const [incoming, setIncoming] = useState<Message[]>([]);
  const [catalog, setCatalog] = useState<Message[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [channelsChecked, setChannelsChecked] = useState(false);
  const [unread, setUnread] = useState<Unread>();
  const [target, setTarget] = useState<ChatTarget>();
  const [filter, setFilter] = useState<Filter>('all');
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [detail, setDetail] = useState(false);
  const [focus, setFocus] = useState<number>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchPosition, setSearchPosition] = useState<SearchPosition>();
  const [search, setSearch] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const [unreadRefresh, setUnreadRefresh] = useState(0);
  const refreshUnreadSnapshot = useRef<() => void>(undefined);
  const [access, setAccess] = useState(0);
  const [connection, setConnection] = useState<'connecting' | 'ready' | 'reconnecting'>('connecting');
  const [sending, setSending] = useState(false);
  const drafts = useRef(new Map<string, Draft>());
  const requestedReads = useRef<{ key: string; ids: Set<number> }>(null);
  const searchNavigation = useRef(0);
  const restore = useRef(true);
  const listTrigger = useRef<HTMLElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const threadTitle = useRef<HTMLHeadingElement>(null);
  const offline = connection === 'reconnecting';
  const channel = target?.kind === 'channel' ? channels.find(item => item.id === target.id) : undefined;
  const topic = target?.kind === 'channel' ? target.topic : undefined;
  const readKey = target && (target.kind === 'direct' || topic !== undefined) ? chatKey(target) : undefined;
  const feed = useMessagePage('/messages', request, fail, refresh, access, offline);
  const direct = useMessagePage(target?.kind === 'direct' ? messageUrl('/messages', { conversation: target.anchor, around: focus }) : undefined,
    request, fail, refresh, 0, offline);
  const channelPage = useMessagePage(channel && topic !== undefined ? messageUrl('/channels/' + channel.id + '/messages', { topic, around: focus }) : undefined,
    request, fail, refresh, access, offline);
  const resultPage = useMessagePage(searchOpen || searchPosition ? messageUrl('/messages', { q: search }) : undefined,
    request, fail, searchRefresh, access, offline);

  useEffect(() => {
    if (!channelsChecked || !restore.current) return;
    let active = true;
    const saved = preference<Selection>(selectionKey);
    async function validate() {
      if (saved?.kind === 'direct' && Number.isSafeInteger(saved.anchor)) {
        const message = await request<Message>('/messages/' + saved.anchor);
        if (message.conversation) return { kind: 'direct', anchor: message.id, conversation: message.conversation, latest: message } as const;
      }
      if (saved?.kind === 'channel' && Number.isSafeInteger(saved.id) && typeof saved.topic === 'string') {
        const topics = await request<string[]>(`/channels/${saved.id}/topics`);
        const topic = topics.find(topic => topicKey(topic) === topicKey(saved.topic));
        if (topic !== undefined) return { kind: 'channel', id: saved.id, topic } as const;
      }
    }
    void validate().then(allowed => {
      if (!active || !restore.current) return;
      restore.current = false;
      if (!allowed) {
        if (saved) savePreference(selectionKey, null);
        return;
      }
      setTarget(allowed);
      if (allowed.kind === 'channel') setExpanded(ids => new Set([...ids, allowed.id]));
      setDetail(true);
    }).catch(error => {
      if (!active || !restore.current) return;
      if (accessDenied(error)) {
        restore.current = false;
        savePreference(selectionKey, null);
      } else fail(error);
    });
    return () => { active = false; };
  }, [channelsChecked, selectionKey, request, fail]);

  useEffect(() => {
    let active = true;
    let revision = 0;
    let catalogRequested = false;
    let readyOnce = false;
    const clearChannels = () => {
      revision++;
      searchNavigation.current++;
      catalogRequested = false;
      setChannels([]);
      setChannelsChecked(false);
      setCatalog(items => items.filter(message => message.channel_id === null));
      setIncoming(items => items.filter(message => message.channel_id === null));
      setUnread(undefined);
      setAccess(value => value + 1);
    };
    const refreshCatalog = () => {
      catalogRequested = true;
      const version = ++revision;
      void request<Channel[]>('/channels').then(items => {
        if (!active || version !== revision) return;
        setChannels(items);
        setChannelsChecked(true);
        setTarget(current => current?.kind === 'channel' && !items.some(item => item.id === current.id) ? undefined : current);
      }).catch(error => {
        if (active && version === revision) { catalogRequested = false; fail(error); }
      });
      void request<Message[]>('/chat/recent').then(items => {
        if (active && version === revision) setCatalog(items);
      }).catch(error => { if (active && version === revision) fail(error); });
    };
    let events: EventSource | undefined;
    let cursor = '';
    const reconnecting = () => {
      clearChannels();
      setConnection('reconnecting');
    };
    const disconnect = () => { events?.close(); reconnecting(); };
    const connect = () => {
      events?.close();
      events = new EventSource(messageUrl(api + '/events', { after: cursor || undefined }));
      events.addEventListener('cursor', event => { cursor = event.lastEventId; });
      events.addEventListener('message', event => {
        cursor = event.lastEventId;
        const message = JSON.parse(event.data) as Message;
        setIncoming(items => merge(items, [message]));
        if (message.unread && !message.is_own) setUnreadRefresh(value => value + 1);
      });
      events.addEventListener('ready', () => {
        if (!catalogRequested) refreshCatalog();
        setConnection('ready');
        if (readyOnce) setRefresh(value => value + 1);
        readyOnce = true;
        setUnreadRefresh(value => value + 1);
      });
      events.addEventListener('error', reconnecting);
      events.addEventListener('channels-changed', () => {
        clearChannels();
        refreshCatalog();
        setUnreadRefresh(value => value + 1);
      });
      events.addEventListener('unread-changed', () => setUnreadRefresh(value => value + 1));
    };
    window.addEventListener('offline', disconnect);
    window.addEventListener('online', connect);
    if (navigator.onLine) { refreshCatalog(); connect(); }
    else reconnecting();
    return () => {
      active = false;
      events?.close();
      window.removeEventListener('offline', disconnect);
      window.removeEventListener('online', connect);
    };
  }, [request, fail]);

  useEffect(() => {
    if (connection !== 'ready') return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    let dirty = false;
    let next = 0;
    function schedule() {
      dirty = true;
      if (!active || timer || pending) return;
      timer = setTimeout(() => void load(), Math.max(0, next - Date.now()));
    }
    async function load() {
      timer = undefined;
      pending = true;
      dirty = false;
      // This snapshot can span several personal Zulip pages. Coalesce bursts into one refresh.
      next = Date.now() + 2_500;
      try {
        const snapshot = await request<Unread>('/chat/unread');
        if (active) setUnread(snapshot);
      } catch (error) {
        if (active) fail(error);
      } finally {
        pending = false;
        if (dirty) schedule();
      }
    }
    refreshUnreadSnapshot.current = schedule;
    schedule();
    return () => {
      active = false;
      refreshUnreadSnapshot.current = undefined;
      clearTimeout(timer);
    };
  }, [access, connection, request, fail]);

  useEffect(() => { refreshUnreadSnapshot.current?.(); }, [unreadRefresh]);

  useLayoutEffect(() => {
    if (readKey && requestedReads.current?.key !== readKey) requestedReads.current = { key: readKey, ids: new Set() };
  }, [readKey]);

  const markVisible = useCallback((ids: number[]) => {
    const visit = requestedReads.current;
    if (connection !== 'ready' || !visit || visit.key !== readKey) return;
    const fresh = ids.filter(id => !visit.ids.has(id));
    fresh.forEach(id => visit.ids.add(id));
    for (let start = 0; start < fresh.length; start += 100) {
      const batch = fresh.slice(start, start + 100);
      void request('/chat/read', 'POST', { ids: batch }).then(() => setUnreadRefresh(value => value + 1)).catch(error => {
        batch.forEach(id => visit.ids.delete(id));
        if (!accessDenied(error)) fail(error);
      });
    }
  }, [connection, readKey, request, fail]);

  const recent = merge(merge(catalog, feed.items), incoming);
  const conversations = new Map<string, DirectChat>();
  const latestChannel = new Map<number, Message>();
  for (const message of [...recent].reverse()) {
    if (message.conversation && !conversations.has(message.conversation.key)) {
      conversations.set(message.conversation.key, { kind: 'direct', anchor: message.id, conversation: message.conversation, latest: message });
    }
    if (message.channel_id !== null && !latestChannel.has(message.channel_id)) latestChannel.set(message.channel_id, message);
  }
  if (target?.kind === 'direct' && !conversations.has(target.conversation.key)) conversations.set(target.conversation.key, target);
  const isAllowed = (message: Message) => message.channel_id === null || channels.some(item => item.id === message.channel_id);
  const found = resultPage.items.filter(isAllowed);
  const history = target?.kind === 'direct' ? direct : channelPage;
  const messages = target?.kind === 'direct' ? merge(focus ? [] : incoming.filter(message => message.conversation?.key === target.conversation.key), direct.items)
    : channel && topic !== undefined ? merge(focus ? [] : incoming.filter(message =>
      message.channel_id === channel.id && topicKey(message.topic) === topicKey(topic)), channelPage.items) : [];

  function select(next: ChatTarget) {
    restore.current = false;
    setTarget(next);
    if (next.kind === 'direct') savePreference(selectionKey, { kind: 'direct', anchor: next.anchor });
    if (next.kind === 'channel' && next.topic !== undefined) {
      savePreference(selectionKey, { kind: 'channel', id: next.id, topic: next.topic });
    }
  }

  function showDetail(trigger?: HTMLElement) {
    if (trigger) listTrigger.current = trigger;
    setDetail(true);
    if (matchMedia(narrowScreen).matches) requestAnimationFrame(() => threadTitle.current?.focus({ preventScroll: true }));
  }

  function show(next: ChatTarget, button?: HTMLButtonElement) {
    searchNavigation.current++;
    setSearchPosition(undefined);
    setSearchOpen(false);
    setFocus(undefined);
    const draft = drafts.current.get(chatKey(next));
    select(next.kind === 'direct' && draft?.pending && draft.anchor !== undefined ? { ...next, anchor: draft.anchor } : next);
    showDetail(button);
  }

  function showList() {
    searchNavigation.current++;
    setSearchOpen(false);
    setSearchPosition(undefined);
    setDetail(false);
    requestAnimationFrame(() => {
      const previous = listTrigger.current;
      (previous?.isConnected ? previous : searchField.current)?.focus({ preventScroll: true });
    });
  }

  function togglePin(key: string) {
    const updated = pins.includes(key) ? pins.filter(pin => pin !== key) : [...pins, key];
    setPins(updated);
    savePreference(pinsKey, updated);
  }

  async function openMessage(message: Message, top: number) {
    const operation = ++searchNavigation.current;
    try {
      const current = await request<Message>('/messages/' + message.id);
      if (operation !== searchNavigation.current) return;
      if (current.channel_id !== null) {
        const channelId = current.channel_id;
        if (!channels.some(item => item.id === channelId)) return;
        setExpanded(ids => new Set([...ids, channelId]));
        select({ kind: 'channel', id: channelId, topic: current.topic });
      } else if (current.conversation) select({ kind: 'direct', anchor: current.id, conversation: current.conversation, latest: current });
      setSearchPosition({ id: current.id, top });
      setFocus(current.id);
      setSearchOpen(false);
      setDetail(true);
    } catch (error) { if (operation === searchNavigation.current) fail(error); }
  }

  async function sent(id: number, sentTopic?: string) {
    const delivered = await request<Message>('/messages/' + id);
    setIncoming(items => merge(items, [delivered]));
    if (target?.kind === 'channel' && target.create && sentTopic) {
      select({ kind: 'channel', id: target.id, topic: sentTopic });
    } else if (target?.kind === 'new' && delivered.conversation) {
      select({ kind: 'direct', anchor: delivered.id, conversation: delivered.conversation, latest: delivered });
    }
  }

  const rows = [
    ...(filter === 'channel' ? [] : [...conversations.values()]
      .filter(item => filter === 'all' || (filter === 'group') === isGroup(item.conversation))
      .map(item => ({ kind: 'direct' as const, item, key: pinKey(item), latest: item.latest }))),
    ...((filter === 'all' || filter === 'channel') ? channels.map(item =>
      ({ kind: 'channel' as const, item, key: 'channel:' + item.id, latest: latestChannel.get(item.id) })) : [])
  ].sort((a, b) => (filter === 'all' ? Number(pins.includes(b.key)) - Number(pins.includes(a.key)) : 0) ||
    (b.latest?.timestamp ?? 0) - (a.latest?.timestamp ?? 0) || (b.latest?.id ?? 0) - (a.latest?.id ?? 0));

  const title = searchOpen ? 'Результаты поиска' : target?.kind === 'direct' ? conversationTitle(target.conversation)
    : channel ? channel.name : target?.kind === 'new' ? 'Новый чат' : undefined;
  const composerTarget = !searchOpen && target && (target.kind !== 'channel' || channel) ? target : undefined;
  const composerKey = composerTarget && chatKey(composerTarget);
  const openThread = searchOpen || Boolean(composerTarget);
  const activePin = composerTarget && composerTarget.kind !== 'new' ? pinKey(composerTarget) : undefined;

  return <section className="chats fjord-chat">
    <h2 className="sr-only">Чаты</h2>
    {connection !== 'ready' && <Feedback>{offline ? 'Восстанавливаем соединение…' : 'Подключаемся к чату…'}</Feedback>}
    <div className={'panel chat-layout' + (detail && openThread ? ' chat-detail-open' : '')}>
      <aside className="chat-navigation" aria-label="Диалоги">
        <div className="chat-tools">
          <div className="chat-tools-row">
            <form role="search" className="chat-search" onSubmit={event => {
              event.preventDefault();
              if (sending) return;
              const query = String(new FormData(event.currentTarget).get('query') ?? '').trim();
              if (query) {
                searchNavigation.current++;
                restore.current = false;
                setSearchPosition(undefined);
                setSearch(query);
                setSearchOpen(true);
                setSearchRefresh(value => value + 1);
                showDetail(searchField.current ?? undefined);
              }
            }}>
              <input ref={searchField} aria-label="Поиск по сообщениям" type="search" name="query" maxLength={100} required placeholder="Поиск в чатах" />
              <button className="icon-button secondary" type="submit" aria-label="Найти" title="Найти" disabled={sending}><Icon name="search" /></button>
            </form>
            <button className="icon-button secondary" type="button" aria-label="Новый чат" title="Новый чат"
              disabled={sending} onClick={event => show({ kind: 'new' }, event.currentTarget)}><Icon name="plus" /></button>
          </div>
          <div className="chat-tabs" role="group" aria-label="Тип чата">
            {filters.map(([id, name]) => <button key={id} className="secondary" type="button" aria-pressed={filter === id}
              onClick={() => setFilter(id)}>{name}</button>)}
          </div>
        </div>
        <div className="chat-sidebar-scroll pane-scroll">
          <ul className="chat-rows" aria-label="Беседы и каналы">
            {rows.map(row => {
              const pinned = filter === 'all' && pins.includes(row.key);
              const toggle = filter === 'all' ? () => togglePin(row.key) : undefined;
              return row.kind === 'direct' ? <DirectEntry key={row.key} item={row.item} pinned={pinned} togglePin={toggle} disabled={sending}
                active={!searchOpen && target?.kind === 'direct' && target.conversation.key === row.item.conversation.key}
                unread={unread?.direct[row.item.conversation.key] ?? 0} choose={button => show(row.item, button)} />
                : <ChannelEntry key={row.key} channel={row.item} pinned={pinned} togglePin={toggle} disabled={sending} expanded={expanded.has(row.item.id)}
                  active={!searchOpen && target?.kind === 'channel' && target.id === row.item.id ? target : undefined}
                  latest={row.latest} unread={unread?.channels.find(channel => channel.id === row.item.id)?.topics ?? []} request={request} fail={fail}
                  toggle={() => setExpanded(current => {
                    const next = new Set(current);
                    if (next.has(row.item.id)) next.delete(row.item.id);
                    else next.add(row.item.id);
                    return next;
                  })}
                  choose={(value, button) => show({ kind: 'channel', id: row.item.id, topic: value ?? undefined, create: value === null }, button)} />;
            })}
          </ul>
          {!offline && !feed.busy && !rows.length && <Feedback tone="empty">Чатов пока нет.</Feedback>}
          {feed.hasOlder && filter !== 'channel' && <div className="chat-older-conversations"><button className="secondary" type="button"
            disabled={feed.busy} onClick={() => void feed.older()}>Загрузить ранние чаты</button></div>}
          <ChannelManagement people={people} request={request} fail={fail} />
        </div>
      </aside>

      <section className="chat-thread" aria-label={searchOpen ? 'Результаты поиска' : channel ? 'Канал ' + channel.name : 'Переписка'}>
        {title && <header className="thread-head">
          <button className="icon-button secondary chat-back" type="button" aria-label="Назад к списку чатов"
            onClick={showList}><Icon name="back" /></button>
          {!searchOpen && (channel || target?.kind === 'direct') && <Avatar name={title} />}
          <div className="thread-name">
            <h3 ref={threadTitle} tabIndex={-1}>{title}</h3>
            {!searchOpen && channel && <div className="thread-subtitle">
              <span>{topic !== undefined ? topic || 'Общий чат' : 'Новая тема'}</span>
              {channel.private && <Badge>Закрытый канал</Badge>}
            </div>}
            {!searchOpen && target?.kind === 'direct' && <span className="meta">{isGroup(target.conversation) ? 'Группа' : 'Личная беседа'}</span>}
          </div>
          {activePin && filter === 'all' && <PinButton pinned={pins.includes(activePin)} channel={Boolean(channel)} toggle={() => togglePin(activePin)} />}
          {searchOpen && <button className="secondary" type="button" onClick={() => {
            searchNavigation.current++; setSearchOpen(false); setSearchPosition(undefined);
          }}>
            {target ? 'Вернуться в чат' : 'Закрыть поиск'}
          </button>}
          {!searchOpen && searchPosition && <button className="secondary" type="button" onClick={() => setSearchOpen(true)}>К результатам</button>}
        </header>}
        {searchOpen ? <ChatMessages key={'search:' + searchRefresh} messages={found} channels={channels} open={(message, top) => void openMessage(message, top)}
          returnPosition={searchPosition} page={resultPage}>
          {!offline && !found.length && <Feedback tone={resultPage.busy ? 'info' : 'empty'}>{resultPage.busy ? 'Загрузка…' : 'Ничего не найдено.'}</Feedback>}
        </ChatMessages> : <ChatMessages key={'messages:' + composerKey + ':' + (focus ?? '')} messages={messages} channels={channels}
          focus={focus} read={readKey && history.loaded ? markVisible : undefined} page={composerTarget && history}>
          {focus && <button className="secondary" type="button" onClick={() => setFocus(undefined)}>К новым сообщениям</button>}
          {!openThread && <div className="chat-no-target"><Feedback tone="empty">Выберите чат</Feedback></div>}
          {history.busy && !messages.length && !offline && <Feedback>Загрузка переписки…</Feedback>}
        </ChatMessages>}
        {composerTarget && composerKey && <Composer key={'composer:' + composerKey} target={composerTarget} people={people} userId={userId} request={request}
          fail={fail} clearError={clearError} onSent={sent} setSending={setSending} initialDraft={drafts.current.get(composerKey)}
          saveDraft={draft => {
            if (draft.content || draft.files.length) drafts.current.set(composerKey, draft);
            else drafts.current.delete(composerKey);
          }} />}
      </section>
    </div>
  </section>;
}

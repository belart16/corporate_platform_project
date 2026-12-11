import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { CreateRoom, CreateTopic, RoomDetails, type RoomDraft, type RoomManagement, type RoomPerson } from './channel-management';
import { dayLabel, merge, messageDate, messageUrl, timeLabel, useMessagePage, type Message, type MessageActivity, type Request } from './chat-history';
import { ChannelEntry, DirectEntry, RoomAvatar, chatKey, conversationTitle, isGroup, pinKey, roomActivity, topicKey, topicPinKey, useLegacyTopicSearch,
  type Channel, type ChatTarget, type Contact, type DirectChat, type RoomNotice, type TopicUnread } from './chat-list';
import { Avatar, Badge, CloseButton, Dialog, Feedback, Icon, SearchField } from './ui';
import './fjord-chat.css';

type PendingMessage = { payload: string; files: File[]; key: string };
type Draft = { content: string; files: File[]; pending?: PendingMessage; anchor?: number };
const api = '/api/v1';
const maxAttachments = 5;
const mebibyte = 1024 * 1024;
const maxAttachmentBytes = 100 * mebibyte;
const fileSizeFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

const fileLimits = 'До 5 файлов, всего до 100 МиБ. PDF, DOCX, XLSX, PPTX, TXT и MD.';
const narrowScreen = '(width < 48rem)';

function fileSize(bytes: number) {
  if (bytes < 1024) return `${fileSizeFormat.format(bytes)} Б`;
  if (bytes < mebibyte) return `${fileSizeFormat.format(bytes / 1024)} КиБ`;
  return `${fileSizeFormat.format(bytes / mebibyte)} МиБ`;
}

function attachmentIssue(files: File[]) {
  if (files.length > maxAttachments) return 'Приложите не более пяти файлов.';
  if (files.reduce((size, file) => size + file.size, 0) > maxAttachmentBytes) return 'Вложения вместе превышают 100 МиБ.';
}

function messageRequest(content: string, target: object, prior: PendingMessage | null, files: File[]) {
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

type SearchPosition = { id: number; top: number };

function OlderAtEnd({ page }: { page: ReturnType<typeof useMessagePage> }) {
  const end = useRef<HTMLSpanElement>(null);
  const load = useRef(page.older);
  useLayoutEffect(() => { load.current = page.older; }, [page.older]);
  useEffect(() => {
    const marker = end.current;
    if (!marker || !page.hasOlder) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void load.current();
    }, { root: marker.closest('.pane-scroll'), rootMargin: '0px 0px 72px' });
    observer.observe(marker);
    return () => observer.disconnect();
  }, [page.hasOlder, page.items.length]);
  return <span ref={end} className="chat-page-marker" aria-hidden="true" />;
}

function ChatMessages({ messages, channels, focus, open, read, page, returnPosition, activity, notices = [], children }: { messages: Message[];
  channels: Channel[]; focus?: number; open?: (message: Message, top: number) => void;
  read?: (ids: number[]) => void; page?: ReturnType<typeof useMessagePage>;
  returnPosition?: SearchPosition; activity?: ActivityActions; notices?: RoomNotice[]; children?: React.ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLDivElement>(null);
  const nearEnd = useRef(true);
  const [unseenAfter, setUnseenAfter] = useState<number>();
  const restored = useRef(false);
  const olderAnchor = useRef<{ row: HTMLElement; offset: number }>(null);
  const loadingOlder = useRef(false);
  const hasFocus = messages.some(message => message.id === focus);
  const latest = messages.at(-1)?.id;
  const oldest = messages[0]?.id;
  const historyLoaded = page?.loaded;
  const firstAt = messages[0]?.timestamp;
  const lastAt = messages.at(-1)?.timestamp;
  const usableNotices = notices.filter(notice => {
    const time = Date.parse(notice.at) / 1000;
    return (focus === undefined || !page?.hasOlder || !firstAt || time >= firstAt) && (!page?.hasNewer || !lastAt || time <= lastAt);
  });
  const latestNotice = usableNotices.at(-1)?.id;
  const timeline = [...messages.map(message => ({ message, date: messageDate(message) })),
    ...usableNotices.map(notice => ({ notice, date: new Date(notice.at) }))];
  if (usableNotices.length) timeline.sort((left, right) => (left.date?.valueOf() ?? 0) - (right.date?.valueOf() ?? 0));
  const hasNew = !open && focus === undefined && unseenAfter !== undefined && messages.some(message => message.id > unseenAfter);
  useLayoutEffect(() => {
    const pane = list.current;
    const anchor = olderAnchor.current;
    if (!pane || !anchor || !pane.contains(anchor.row)) return;
    pane.scrollTop += anchor.row.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.offset;
    olderAnchor.current = null;
  }, [oldest]);
  useLayoutEffect(() => {
    if (!open && (focus === undefined || page?.latest) && list.current && nearEnd.current) list.current.scrollTop = list.current.scrollHeight;
  }, [latest, latestNotice, historyLoaded, page?.latest, Boolean(open), focus]);
  useLayoutEffect(() => {
    const pane = list.current;
    if (pane && focused.current) {
      focused.current.focus({ preventScroll: true });
      pane.scrollTop += focused.current.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 3;
    }
  }, [focus, hasFocus]);
  useLayoutEffect(() => {
    const pane = list.current;
    if (!pane || !returnPosition || restored.current) return;
    const result = pane.querySelector<HTMLButtonElement>(`[data-message-id="${returnPosition.id}"] [data-open-message]`);
    if (!result) return;
    restored.current = true;
    pane.scrollTop = returnPosition.top;
    result.focus({ preventScroll: true });
  }, [returnPosition, messages]);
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
  async function loadOlder() {
    const pane = list.current;
    if (!pane || !page?.hasOlder || page.busy || loadingOlder.current) return;
    rememberVisibleRow(pane);
    loadingOlder.current = true;
    try { if (!await page.older()) olderAnchor.current = null; }
    finally { loadingOlder.current = false; }
  }
  return <><div className="chat-history pane-scroll" ref={list} tabIndex={0} role="region" aria-label="История сообщений" onScroll={event => {
    const pane = event.currentTarget;
    const atEnd = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
    if (atEnd !== nearEnd.current) setUnseenAfter(atEnd ? undefined : latest);
    nearEnd.current = atEnd;
    if (olderAnchor.current) rememberVisibleRow(pane);
    if (!open && pane.scrollTop <= 24 && !nearEnd.current) void loadOlder();
    if (!open && atEnd && page?.hasNewer) void page.newer();
  }} onWheel={event => {
    if (!open && event.deltaY < 0 && event.currentTarget.scrollTop <= 24) void loadOlder();
    if (!open && event.deltaY > 0 && nearEnd.current && page?.hasNewer) void page.newer();
  }} onKeyDown={event => {
    if (!open && event.target === event.currentTarget && ['Home', 'PageUp', 'ArrowUp'].includes(event.key) &&
        event.currentTarget.scrollTop <= 24) void loadOlder();
    if (!open && event.target === event.currentTarget && ['End', 'PageDown', 'ArrowDown'].includes(event.key) &&
        nearEnd.current && page?.hasNewer) void page.newer();
  }}>
    {children}
    {!!timeline.length && <ul className="message-list" aria-label="Сообщения">{timeline.map((item, index) => {
      const { date } = item;
      const day = date && dayLabel.format(date);
      const previous = timeline[index - 1];
      const dayMark = day && (!previous?.date || dayLabel.format(previous.date) !== day) &&
        <div className="chat-day"><time dateTime={date!.toISOString()}>{day}</time></div>;
      if ('notice' in item) return <li key={'notice-' + item.notice.id} className="message-item">
        {dayMark}<div className="chat-system-notice"><span>{item.notice.text}</span></div></li>;
      const { message } = item;
      const channel = open ? channels.find(item => item.id === message.channel_id) : undefined;
      const grouped = !open && !!previous?.date && dayLabel.format(previous.date) === day &&
        'message' in previous && previous.message.sender_id === message.sender_id;
      return <li key={message.id} className={'message-item' + (message.is_own ? ' message-own' : '') + (grouped ? ' message-grouped' : '')}>
        {dayMark}
        <div className="message-row" data-message-id={message.id} data-unread={message.unread && !message.is_own || undefined}
          ref={message.id === focus ? focused : undefined}
          tabIndex={message.id === focus ? -1 : undefined}>
          <Avatar name={message.sender} />
          <MessageBubble message={message} activity={activity} date={date}>
            {!message.is_own && !grouped && <strong className="message-author">{message.sender}</strong>}
            {open && message.conversation && <span className="meta">{conversationTitle(message.conversation)}</span>}
            {channel && <span className="meta">{channel.parentName ?? channel.name}
              <span className="chat-message-topic">{channel.parentId ? channel.name : message.topic || 'Общий чат'}</span></span>}
            {message.content.trim() && <p className="content">{message.content}</p>}
            {message.files.map(file => <a key={file} href={`${api}/messages/${message.id}/files/${file}`}>
              {message.file_names?.[file - 1] ?? `Скачать вложение ${file}`}
            </a>)}
            {open && <div className="actions"><button className="secondary" type="button" data-open-message=""
              onClick={() => open(message, list.current?.scrollTop ?? 0)}>Открыть сообщение</button></div>}
          </MessageBubble>
        </div>
      </li>;
    })}</ul>}
    {open && page && <OlderAtEnd page={page} />}
  </div>
    <span className="sr-only" role="status">{hasNew ? 'В чате есть новые сообщения' : ''}</span>
  </>;
}

function Composer({ target, request, fail, clearError, onSent, setSending, initialDraft, saveDraft }: {
  target: ChatTarget; request: Request;
  fail: (error: unknown) => void; clearError: () => void;
  onSent: (id: number) => Promise<void>; setSending: (sending: boolean) => void;
  initialDraft?: Draft; saveDraft: (draft: Draft) => void;
}) {
  const [files, setFiles] = useState<File[]>(initialDraft?.files ?? []);
  const [content, setContent] = useState(initialDraft?.content ?? '');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const [sendError, setSendError] = useState('');
  const [status, setStatus] = useState('');
  const sending = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const extraPicker = useRef<HTMLInputElement>(null);
  const attach = useRef<HTMLButtonElement>(null);
  const fileTitle = useRef<HTMLHeadingElement>(null);
  const pending = useRef<PendingMessage>(initialDraft?.pending ?? null);
  const issue = attachmentIssue(files);
  useLayoutEffect(() => { if (preview) fileTitle.current?.focus({ preventScroll: true }); }, [preview]);

  function closePreview() {
    setPreview(false);
    requestAnimationFrame(() => attach.current?.focus({ preventScroll: true }));
  }

  function rememberDraft(content: string, files: File[]) {
    saveDraft({ content, files, pending: pending.current ?? undefined, anchor: target.kind === 'direct' ? target.anchor : undefined });
  }

  function updateFiles(items: File[]) {
    setFiles(items);
    setSendError('');
    rememberDraft(content, items);
  }

  function updateContent(value: string) {
    setContent(value);
    setSendError('');
    setStatus('');
    rememberDraft(value, files);
  }

  function chooseFiles(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.currentTarget.files ?? []);
    if (selected.length) { updateFiles([...files, ...selected]); setPreview(true); }
    event.currentTarget.value = '';
  }

  async function send() {
    if (sending.current || issue || (!content.trim() && !files.length)) return;
    const destination = target.kind === 'direct' ? { replyTo: target.anchor } :
      target.kind === 'channel' ? { channelId: target.id, topic: target.topic } : { recipientId: target.person.id };
    const submission = messageRequest(content, destination, pending.current, files);
    pending.current = submission.pending;
    rememberDraft(content, files);
    sending.current = true;
    setBusy(true);
    setSending(true);
    setSendError('');
    setStatus(files.length ? 'Отправляем файлы…' : 'Отправляем сообщение…');
    clearError();
    let accepted = false;
    try {
      const delivery = await request<{ id: number }>(submission.path, 'POST', submission.body, submission.pending.key);
      accepted = true;
      setFiles([]);
      setContent('');
      setPreview(false);
      saveDraft({ content: '', files: [] });
      pending.current = null;
      setStatus('Отправлено. Обновляем переписку…');
      await onSent(delivery.id);
      setStatus('');
    } catch (error) {
      if (typeof error === 'object' && error && 'status' in error && error.status === 401) {
        setStatus('');
        fail(error);
      } else if (accepted) {
        setStatus('Отправлено. Не удалось обновить переписку.');
      } else if (accessDenied(error)) {
        setStatus('');
        setPreview(false);
        fail(error);
      } else {
        setStatus('');
        setSendError(error instanceof Error && 'status' in error ? error.message : 'Проверьте соединение и повторите отправку.');
      }
    }
    finally {
      sending.current = false; setBusy(false); setSending(false);
      if (accepted && preview) requestAnimationFrame(() => attach.current?.focus({ preventScroll: true }));
    }
  }

  function submit() {
    if (sending.current) return;
    if (files.length) setPreview(true); else void send();
  }

  const feedback = (showStatus: boolean, problem?: string, retry?: () => void) => <>
    <p className={showStatus && status ? 'chat-send-status' : 'sr-only'} role="status">{showStatus && status}</p>
    {problem && <div className="chat-send-error">
      <Feedback tone="error">{issue || `Не удалось отправить. ${problem}`}</Feedback>
      {retry && <button className="secondary" type="button" onClick={event => {
        event.currentTarget.form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
        retry();
      }}>Повторить отправку</button>}
    </div>}
  </>;

  return <><form className="fjord-composer" hidden={preview} onSubmit={event => {
    event.preventDefault();
    submit();
  }}>
    {feedback(!preview, preview ? undefined : sendError, sendError && !issue ? submit : undefined)}
    <input ref={picker} aria-label="Файлы" type="file" multiple accept=".pdf,.docx,.xlsx,.pptx,.txt,.md" hidden disabled={busy}
      onChange={chooseFiles} />
    <div className="chat-composer-main">
      <button ref={attach} className="secondary icon-button chat-attach" type="button" disabled={busy}
        onClick={() => { if (files.length) setPreview(true); else picker.current?.click(); }}
        aria-label="Добавить файлы" aria-description={fileLimits}><Icon name="clip" />{files.length > 0 && <Badge tone="info">{files.length}</Badge>}</button>
      <textarea rows={1} name="content" maxLength={4000} readOnly={busy} aria-label="Сообщение" placeholder="Сообщение…"
        value={content} onChange={event => updateContent(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 ||
              matchMedia(`${narrowScreen}, (pointer: coarse)`).matches) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      <button className="icon-button chat-send" type="submit" aria-disabled={busy || (!content.trim() && !files.length)}
        aria-label="Отправить сообщение" title="Отправить сообщение"><Icon name="send" /></button>
    </div>
  </form>
  {preview && <section className="chat-file-preview" aria-label={`Выбрано файлов: ${files.length}`} onKeyDown={event => {
    if (event.key === 'Escape' && !busy) { event.stopPropagation(); closePreview(); }
  }}>
    <header className="chat-context-header"><h2 ref={fileTitle} tabIndex={-1}>Выбрано файлов: {files.length}</h2>
      <CloseButton label="Закрыть" disabled={busy} onClick={closePreview} /></header>
    <form onSubmit={event => { event.preventDefault(); void send(); }}>
      {files.length > 0 && <ul className="selected-attachments pane-scroll" aria-label="Выбранные файлы">
        {files.map((file, index) => <li key={`${index}:${file.name}`}>
          <span className="chat-file-symbol" aria-hidden="true"><Icon name="file" /></span>
          <div><span>{file.name}</span><small>{fileSize(file.size)}</small></div>
          <button type="button" className="secondary icon-button" disabled={busy} aria-label={`Удалить ${file.name}`}
            onClick={() => updateFiles(files.filter((_, position) => index !== position))}><Icon name="close" /></button>
        </li>)}
      </ul>}
      <button className="secondary" type="button" disabled={busy} aria-description={fileLimits}
        onClick={() => extraPicker.current?.click()}><Icon name="clip" />Добавить ещё</button>
      <input ref={extraPicker} aria-label="Дополнительные файлы" type="file" multiple accept=".pdf,.docx,.xlsx,.pptx,.txt,.md"
        hidden disabled={busy} onChange={chooseFiles} />
      <div className="chat-file-caption">
        <textarea rows={2} maxLength={4000} aria-label="Подпись" placeholder="Добавить подпись" readOnly={busy}
          value={content} onChange={event => updateContent(event.target.value)} />
        <button className="icon-button" type="submit" aria-disabled={busy || Boolean(issue) || (!files.length && !content.trim())}
          aria-label="Отправить файлы"><Icon name="send" /></button>
      </div>
      {feedback(true, issue || sendError, sendError && !issue ? () => void send() : undefined)}
    </form>
  </section>}
  </>;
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

type TopicMenu = { parent: Channel; topic: string; child?: Channel };
type Menu = { item: Channel | DirectChat | TopicMenu; trigger: HTMLElement; point?: {x: number; y: number}; toggle?: boolean };
type ClearedChat = { conversation: string; through: number };

type ChatAction = {label: string; run: () => void; danger?: boolean; checked?: boolean; symbol?: string };

function ChatMenu({menu, actions, palette, close, label = 'Действия чата'}: {menu: Omit<Menu, 'item'>; actions: ChatAction[];
  palette?: ChatAction[]; close: () => void; label?: string}) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = popup.current;
    if (!element) return;
    const trigger = menu.trigger.getBoundingClientRect();
    const {width, height} = element.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(menu.point?.x ?? trigger.left, innerWidth - width - 8))}px`;
    const below = menu.point?.y ?? trigger.bottom;
    const bottom = menu.trigger.closest('.chat-history')?.getBoundingClientRect().bottom ?? innerHeight;
    const top = below + height + 8 <= bottom ? below : (menu.point?.y ?? trigger.top) - height;
    element.style.top = `${Math.max(8, Math.min(top, innerHeight - height - 8))}px`;
    element.querySelector('button')?.focus();
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!element.contains(target) && !(menu.toggle && menu.trigger.contains(target))) close();
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [menu, close]);
  function option(action: ChatAction, iconOnly = false) {
    return <button key={action.label} role={action.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={action.checked} aria-label={iconOnly ? action.label : undefined} title={iconOnly ? action.label : undefined}
      type="button" className={action.danger ? 'secondary danger' : 'secondary'} onClick={() => {
        close(); action.run();
      }}>{action.symbol && <span aria-hidden="true">{action.symbol}</span>}{!iconOnly && action.label}</button>;
  }
  return <div className="chat-action-menu" ref={popup} role="menu" aria-label={label} onKeyDown={event => {
    if (event.key === 'Escape' || event.key === 'Tab') { if (event.key === 'Escape') event.stopPropagation(); close(); return; }
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
    const active = buttons.findIndex(button => button === document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
      ['ArrowDown', 'ArrowRight'].includes(event.key) ? (active + 1) % buttons.length :
      ['ArrowUp', 'ArrowLeft'].includes(event.key) ? (active + buttons.length - 1) % buttons.length : -1;
    if (next !== -1) { event.preventDefault(); buttons[next]?.focus(); }
  }}>
    {palette && <div className="message-reaction-picker" role="group" aria-label="Реакции">{palette.map(action => option(action, true))}</div>}
    {actions.map(action => option(action))}
  </div>;
}

const reactionPalette = [
  { code: '1f44d', name: 'Палец вверх', symbol: '👍' }, { code: '2764', name: 'Сердце', symbol: '❤️' },
  { code: '1f44c', name: 'Окей', symbol: '👌' }, { code: '1f525', name: 'Огонь', symbol: '🔥' },
  { code: '2705', name: 'Готово', symbol: '✅' }, { code: '1f60a', name: 'Улыбка', symbol: '😊' },
  { code: '1f609', name: 'Подмигивание', symbol: '😉' }, { code: '1f62d', name: 'Плач', symbol: '😭' },
  { code: '1f605', name: 'Неловкий смех', symbol: '😅' }, { code: '1f979', name: 'Сдерживаю слёзы', symbol: '🥹' },
  { code: '1f607', name: 'Ангел', symbol: '😇' }
];
type ActivityActions = { request: Request; fail: (error: unknown) => void; update: (items: MessageActivity[], stars?: boolean) => void };

function MessageBubble({ message, date, activity, children }: { message: Message; date?: Date;
  activity?: ActivityActions; children: React.ReactNode }) {
  const [menu, setMenu] = useState<Omit<Menu, 'item'>>();
  const trigger = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement>(null);
  const working = useRef(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<{ selection: string; selected: boolean }>();
  const close = useCallback(() => {
    setMenu(undefined);
    opener.current?.focus({ preventScroll: true });
  }, []);
  function openMenu(source: HTMLElement, point?: { x: number; y: number }) {
    opener.current = source;
    setMenu({ trigger: source, point, toggle: true });
  }
  async function change(selection: string, selected: boolean) {
    if (working.current || !activity) return;
    working.current = true;
    setBusy(true);
    setRetry(undefined);
    try {
      const state = await activity.request<MessageActivity>(`/messages/${message.id}/activity`, 'POST', { selection, selected });
      activity.update([state], selection === 'starred');
    } catch (error) {
      if (accessDenied(error) || (error instanceof Error && 'status' in error && error.status === 401)) activity.fail(error);
      else setRetry({ selection, selected });
    } finally { working.current = false; setBusy(false); }
  }
  const reactions = message.reactions ?? [];
  return <div ref={trigger} className="message-bubble" data-reactions={reactions.length > 0 || undefined}
    tabIndex={activity ? 0 : undefined} aria-haspopup={activity ? 'menu' : undefined}
    aria-expanded={activity ? Boolean(menu) : undefined}
    onContextMenu={event => {
      if (!activity || (event.target as HTMLElement).closest('a')) return;
      event.preventDefault();
      openMenu(event.currentTarget, { x: event.clientX, y: event.clientY });
    }} onKeyDown={event => {
      if (!activity || event.currentTarget !== event.target) return;
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        openMenu(event.currentTarget);
      }
    }}>
    {children}
    <div className="message-meta-row">
    {activity && <div className="message-activity">
      {reactionPalette.map(({ code, name, symbol }) => {
      const reaction = reactions.find(item => item.code === code);
      return reaction && <button key={code} type="button" className="secondary message-reaction" aria-pressed={reaction.selected}
        aria-label={`${name}, ${reaction.count}`} aria-disabled={busy || undefined} onClick={event => {
          if (reaction.selected && reaction.count === 1) trigger.current?.focus({ preventScroll: true });
          else opener.current = event.currentTarget;
          void change(code, !reaction.selected);
        }}>
        <span aria-hidden="true">{symbol} {reaction.count}</span>
        <span className="sr-only">{name}, {reaction.count}{reaction.selected ? ', ваша реакция' : ''}</span>
      </button>;
    })}
    {message.starred && <span className="message-starred"><Icon name="star" /><span className="sr-only">В избранном</span></span>}
    <button className="secondary icon-button quiet-action message-touch-actions" type="button"
      aria-label="Действия с сообщением" aria-haspopup="menu" aria-expanded={Boolean(menu)} aria-disabled={busy || undefined}
      onClick={event => {
        if (menu) close(); else openMenu(event.currentTarget);
      }}><Icon name="smile" /></button>
    {retry && <div className="message-activity-error"><span role="alert">Не удалось сохранить действие.</span>
      <button className="secondary" type="button" onClick={() => {
        trigger.current?.focus({ preventScroll: true });
        void change(retry.selection, retry.selected);
      }}>Повторить</button></div>}
    {menu && <ChatMenu menu={menu} close={close} label="Действия с сообщением" palette={
      reactionPalette.map(({ code, name, symbol }) => {
        const checked = reactions.some(item => item.code === code && item.selected);
        return { label: name, symbol, checked, run: () => void change(code, !checked) };
      })} actions={[{ label: message.starred ? 'Убрать из избранного' : 'В избранное', run: () => void change('starred', !message.starred) }]} />}
    </div>}
    {date && <time className="message-time" dateTime={date.toISOString()}>{timeLabel.format(date)}</time>}
    </div>
  </div>;
}

export function Chats({ people, userId, directRecipient, request, fail, clearError }: {
  people: RoomPerson[]; userId: string; directRecipient?: Contact; request: Request; fail: (error: unknown) => void; clearError: () => void;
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
  const [management, setManagement] = useState<RoomManagement>();
  const [roomsRevision, setRoomsRevision] = useState(0);
  const [noticePage, setNoticePage] = useState<{ roomId: number; notices: RoomNotice[] }>();
  const [creating, setCreating] = useState(false);
  const [newTopic, setNewTopic] = useState<{id: number; trigger: HTMLButtonElement; name: string}>();
  const topicDrafts = useRef(new Map<number, string>());
  const roomDrafts = useRef(new Map<number, RoomDraft>());
  const [roomDetails, setRoomDetails] = useState<{ id: number; trigger: HTMLElement }>();
  const [menu, setMenu] = useState<Menu>();
  const [leaving, setLeaving] = useState<Channel | DirectChat>();
  const [leavingBusy, setLeavingBusy] = useState(false);
  const [channelsChecked, setChannelsChecked] = useState(false);
  const [unread, setUnread] = useState<Unread>();
  const [target, setTarget] = useState<ChatTarget>();
  const [filter, setFilter] = useState<Filter>('all');
  const [listQuery, setListQuery] = useState('');
  const [collapsedMatches, setCollapsedMatches] = useState<Set<number>>(() => new Set());
  const [loadOldChats, setLoadOldChats] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [detail, setDetail] = useState(false);
  const [focus, setFocus] = useState<number>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchPosition, setSearchPosition] = useState<SearchPosition>();
  const [search, setSearch] = useState('');
  const [starredView, setStarredView] = useState(false);
  const [headerSearchOpen, setHeaderSearchOpen] = useState(false);
  const [searchScope, setSearchScope] = useState<{ path: string; params: Record<string, string | number | undefined> }>();
  const headerSearchButton = useRef<HTMLButtonElement>(null);
  const headerSearchField = useRef<HTMLInputElement>(null);
  const [starredRefresh, setStarredRefresh] = useState(0);
  const [activities, setActivities] = useState(new Map<number, MessageActivity>());
  const loadedActivityIds = useRef<number[]>([]);
  const restoreActivityIds = useRef<number[]>([]);
  const updateActivity = useCallback((items: MessageActivity[], stars = false) => {
    if (stars) setStarredRefresh(value => value + 1);
    if (!items.length) return;
    const loaded = new Set(loadedActivityIds.current);
    setActivities(current => {
      const next = new Map([...current].filter(([id]) => loaded.has(id)));
      for (const item of items) next.set(item.id, item);
      return next;
    });
  }, []);
  const [refresh, setRefresh] = useState(0);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const [unreadRefresh, setUnreadRefresh] = useState(0);
  const refreshUnreadSnapshot = useRef<() => void>(undefined);
  const [access, setAccess] = useState(0);
  const [clearances, setClearances] = useState<Record<string, number>>({});
  const clearedEventKey = 'platform:cleared-chat:' + userId;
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
  const rooms = [...channels, ...[...(management?.channels ?? []), ...(management?.groups ?? [])]
    .filter(room => !channels.some(subscribed => subscribed.id === room.id))
    .map<Channel>(room => ({...room, private: true, managed: true, canManage: true, member: false}))];
  for (const child of channels) {
    if (!child.parentId || !child.parentName) continue;
    const index = rooms.findIndex(room => room.id === child.parentId);
    const parent = rooms[index];
    const arrival = child.arrival && (!parent?.arrival || child.arrival.at > parent.arrival.at) ? child.arrival : parent?.arrival;
    if (parent) rooms[index] = { ...parent, partial: parent.member === false, arrival };
    else rooms.push({ id: child.parentId, name: child.parentName, kind: 'channel', private: true, member: false,
      partial: true, independentTopics: true, avatar: child.parentAvatar, arrival });
  }
  const channel = target?.kind === 'channel' ? rooms.find(item => item.id === target.id) : undefined;
  const parentChannel = channel?.parentId ? rooms.find(room => room.id === channel.parentId) : undefined;
  const details = rooms.find(item => item.id === roomDetails?.id);
  const noticeRoom = channel?.managed && channel.member !== false && (!channel.independentTopics) ? channel.id : undefined;
  const notices = noticeRoom !== undefined && noticePage?.roomId === noticeRoom ? noticePage.notices : undefined;
  useEffect(() => {
    if (!noticeRoom || connection !== 'ready') return;
    let active = true;
    const load = () => void request<RoomNotice[]>(`/channels/${noticeRoom}/notices`).then(items => {
      if (active) setNoticePage({ roomId: noticeRoom, notices: items });
    }).catch(error => { if (active && !accessDenied(error)) fail(error); });
    load();
    const refresh = setInterval(() => { if (!document.hidden) load(); }, 10_000);
    return () => { active = false; clearInterval(refresh); };
  }, [noticeRoom, connection, roomsRevision, access, request, fail]);
  const topic = target?.kind === 'channel' ? target.topic : undefined;
  const readKey = target && (target.kind === 'direct' || topic !== undefined) ? chatKey(target) : undefined;
  const feed = useMessagePage(loadOldChats ? '/messages' : undefined, request, fail, refresh, access, offline);
  const direct = useMessagePage(target?.kind === 'direct' ? messageUrl('/messages', { conversation: target.anchor, around: focus }) : undefined,
    request, fail, refresh, 0, offline);
  const channelPage = useMessagePage(channel && channel.member !== false && topic !== undefined ? messageUrl('/channels/' + channel.id + '/messages', { topic, around: focus }) : undefined,
    request, fail, refresh, access, offline);
  const currentSearchScope = target?.kind === 'direct' ? { path: '/messages', params: { conversation: target.anchor } }
    : channel && channel.member !== false && topic !== undefined ? { path: `/channels/${channel.id}/messages`, params: { topic } } : undefined;
  const searchScopeAllowed = !searchScope || !searchScope.path.startsWith('/channels/') || (channel && channel.member !== false);
  const resultsUrl = !(searchOpen || searchPosition) ? undefined : starredView ? messageUrl('/messages', { q: search || undefined, starred: 'true' })
    : searchScope && searchScopeAllowed ? messageUrl(searchScope.path, { ...searchScope.params, q: search }) : undefined;
  const resultPage = useMessagePage(resultsUrl, request, fail, searchRefresh + (starredView ? starredRefresh : 0), access, offline);

  useEffect(() => {
    if (!directRecipient) return;
    let active = true;
    restore.current = false;
    void request<Message | null>('/chat/direct/' + directRecipient.id).then(message => {
      if (!active) return;
      if (message?.conversation) {
        setTarget({kind: 'direct', anchor: message.id, conversation: message.conversation, latest: message});
        savePreference(selectionKey, {kind: 'direct', anchor: message.id});
      } else setTarget({kind: 'contact', person: directRecipient});
      setDetail(true);
    }).catch(error => { if (active) fail(error); });
    return () => {active = false;};
  }, [directRecipient, selectionKey, request, fail]);

  useEffect(() => {
    let active = true;
    void request<RoomManagement>('/channel-management').then(value => { if (active) setManagement(value); })
      .catch(error => { if (active && !accessDenied(error)) fail(error); });
    if (roomsRevision) void request<Channel[]>('/channels').then(value => { if (active) setChannels(value); })
      .catch(error => { if (active && !accessDenied(error)) fail(error); });
    return () => {active = false;};
  }, [access, roomsRevision, request, fail]);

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
        if (saved.topic === '' && channels.some(room => room.id === saved.id && room.kind === 'group')) return saved;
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
      if (allowed.kind === 'channel') setExpanded(ids => new Set([...ids, channels.find(room => room.id === allowed.id)?.parentId ?? allowed.id]));
      setDetail(true);
    }).catch(error => {
      if (!active || !restore.current) return;
      if (accessDenied(error)) {
        restore.current = false;
        savePreference(selectionKey, null);
      } else fail(error);
    });
    return () => { active = false; };
  }, [channelsChecked, channels, selectionKey, request, fail]);

  useEffect(() => {
    let active = true;
    let revision = 0;
    let catalogRequested = false;
    let readyOnce = false;
    let updateArrivals: ReturnType<typeof setTimeout> | undefined;
    const clearChannels = () => {
      revision++;
      searchNavigation.current++;
      catalogRequested = false;
      setManagement(undefined);
      setChannels([]);
      setChannelsChecked(false);
      setCatalog(items => items.filter(message => message.channel_id === null));
      setIncoming(items => items.filter(message => message.channel_id === null));
      setActivities(new Map());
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
        // A management view has no topic and is authorized through the management catalog.
        setTarget(current => current?.kind === 'channel' && current.topic !== undefined &&
          !items.some(item => item.id === current.id) ? undefined : current);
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
      if (loadedActivityIds.current.length) restoreActivityIds.current = loadedActivityIds.current;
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
        if (readyOnce) {
          setRefresh(value => value + 1);
          setStarredRefresh(value => value + 1);
          const ids = [...new Set([...restoreActivityIds.current, ...loadedActivityIds.current])];
          restoreActivityIds.current = [];
          const batches: string[] = [];
          for (let offset = 0; offset < ids.length; offset += 100) batches.push(ids.slice(offset, offset + 100).join(','));
          void Promise.all(batches.map(batch => request<MessageActivity[]>(messageUrl('/chat/message-activity', { ids: batch }))))
            .then(items => { if (active) updateActivity(items.flat()); })
            .catch(error => { if (active) fail(error); });
        }
        readyOnce = true;
        setUnreadRefresh(value => value + 1);
      });
      events.addEventListener('error', reconnecting);
      events.addEventListener('channels-changed', () => {
        clearChannels();
        refreshCatalog();
        // The native subscription event can precede the commit of the invitation record.
        clearTimeout(updateArrivals);
        updateArrivals = setTimeout(() => { if (active && navigator.onLine) refreshCatalog(); }, 750);
        setUnreadRefresh(value => value + 1);
      });
      events.addEventListener('unread-changed', () => setUnreadRefresh(value => value + 1));
      events.addEventListener('message-activity', event => {
        const { items, stars } = JSON.parse(event.data) as { items: MessageActivity[]; stars: boolean };
        updateActivity(items, stars);
      });
    };
    window.addEventListener('offline', disconnect);
    window.addEventListener('online', connect);
    if (navigator.onLine) { refreshCatalog(); connect(); }
    else reconnecting();
    return () => {
      active = false;
      clearTimeout(updateArrivals);
      events?.close();
      window.removeEventListener('offline', disconnect);
      window.removeEventListener('online', connect);
    };
  }, [request, fail, updateActivity]);

  useEffect(() => {
    if (connection !== 'ready') return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    let dirty = false;
    let retried = false;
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
        if (active) { setUnread(snapshot); retried = false; }
      } catch (error) {
        if (active && !retried && error instanceof Error && 'status' in error && error.status === 503) {
          retried = true;
          dirty = true;
          next = Math.max(next, Date.now() + 3_000);
        } else if (active) fail(error);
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
  const isAllowed = (message: Message) => message.channel_id === null
    ? !message.conversation || message.id > (clearances[message.conversation.key] ?? 0)
    : channels.some(item => item.id === message.channel_id);
  const conversations = new Map<string, DirectChat>();
  const latestChannel = new Map<number, Message>();
  for (const message of [...recent].reverse().filter(isAllowed)) {
    if (message.conversation && !conversations.has(message.conversation.key)) {
      conversations.set(message.conversation.key, { kind: 'direct', anchor: message.id, conversation: message.conversation, latest: message });
    }
    if (message.channel_id !== null && !latestChannel.has(message.channel_id)) latestChannel.set(message.channel_id, message);
    const parentId = channels.find(room => room.id === message.channel_id)?.parentId;
    if (parentId && !latestChannel.has(parentId)) latestChannel.set(parentId, message);
  }
  if (target?.kind === 'direct' && !conversations.has(target.conversation.key) && target.anchor > (clearances[target.conversation.key] ?? 0)) {
    conversations.set(target.conversation.key, target);
  }
  const withActivity = (message: Message) => activities.has(message.id) ? { ...message, ...activities.get(message.id) } : message;
  const found = resultPage.items.filter(isAllowed).map(withActivity).filter(message => !starredView || message.starred).reverse();
  const history = target?.kind === 'direct' ? direct : channelPage;
  const messages = (target?.kind === 'direct' ? merge(focus && !history.latest ? [] : incoming.filter(message => message.conversation?.key === target.conversation.key), direct.items)
    : channel && channel.member !== false && topic !== undefined ? merge(focus && !history.latest ? [] : incoming.filter(message =>
      message.channel_id === channel.id && (channel.kind === 'group' || topicKey(message.topic) === topicKey(topic))), channelPage.items) : [])
    .filter(isAllowed).map(withActivity);
  useLayoutEffect(() => {
    loadedActivityIds.current = [...new Set([...messages, ...resultPage.items].map(message => message.id))];
  }, [messages, resultPage.items]);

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
    setHeaderSearchOpen(false);
    setStarredView(false);
    setSearch('');
    setSearchScope(undefined);
    setFocus(undefined);
    const draft = drafts.current.get(chatKey(next));
    select(next.kind === 'direct' && draft?.pending && draft.anchor !== undefined ? { ...next, anchor: draft.anchor } : next);
    showDetail(button);
  }

  function showList() {
    searchNavigation.current++;
    setSearchOpen(false);
    setHeaderSearchOpen(false);
    setStarredView(false);
    setSearch('');
    setSearchScope(undefined);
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
        setExpanded(ids => new Set([...ids, channels.find(room => room.id === channelId)?.parentId ?? channelId]));
        select({ kind: 'channel', id: channelId, topic: channels.find(item => item.id === channelId)?.kind === 'group' ? '' : current.topic });
      } else if (current.conversation) select({ kind: 'direct', anchor: current.id, conversation: current.conversation, latest: current });
      setSearchPosition({ id: current.id, top });
      setFocus(current.id);
      setSearchOpen(false);
      setHeaderSearchOpen(false);
      setDetail(true);
    } catch (error) { if (operation === searchNavigation.current) fail(error); }
  }

  async function sent(id: number) {
    const delivered = await request<Message>('/messages/' + id);
    setIncoming(items => merge(items, [delivered]));
    if (target?.kind === 'contact' && delivered.conversation) {
      select({ kind: 'direct', anchor: delivered.id, conversation: delivered.conversation, latest: delivered });
    }
  }

  const query = topicKey(listQuery.trim()).replaceAll('ё', 'е');
  const matchesTitle = (name: string) => !query || topicKey(name).replaceAll('ё', 'е').includes(query);
  const searchChannels = Boolean(query && !offline && (filter === 'all' || filter === 'channel'));
  const legacyIds = channels.filter(room => !room.parentId && room.kind !== 'group' && !room.independentTopics)
    .map(room => room.id).sort((a, b) => a - b).join(',');
  const legacyTopics = useLegacyTopicSearch(searchChannels, legacyIds, `${userId}:${access}:${roomsRevision}`, request);
  const topicsByRoom = new Map<number, Channel[]>();
  for (const child of channels) if (child.parentId) {
    const siblings = topicsByRoom.get(child.parentId) ?? [];
    siblings.push(child);
    topicsByRoom.set(child.parentId, siblings);
  }
  const rows = [
    ...(filter === 'channel' ? [] : [...conversations.values()]
      .filter(item => (filter === 'all' || (filter === 'group') === isGroup(item.conversation)) && matchesTitle(conversationTitle(item.conversation)))
      .map(item => ({ kind: 'direct' as const, item, key: pinKey(item), latest: item.latest }))),
    ...rooms.filter(item => !item.parentId).filter(item => filter === 'all' || (filter === 'group' && item.kind === 'group') ||
      (filter === 'channel' && item.kind !== 'group')).flatMap(item => {
      const children = topicsByRoom.get(item.id) ?? [];
      const available = item.independentTopics ? children.map(child => ({ name: child.name, latest: latestChannel.get(child.id), arrival: child.arrival }))
        : query && item.member !== false && item.kind !== 'group' ? (legacyTopics.names?.get(item.id) ?? []).map(name => ({ name })) : undefined;
      const matching = query ? available?.filter(topic => matchesTitle(topic.name || 'Общий чат')) : undefined;
      const reveal = Boolean(matching?.length);
      if (!reveal && !matchesTitle(item.name)) return [];
      return [{ kind: 'channel' as const, item, key: 'channel:' + item.id, children, reveal,
        available: reveal ? matching : available, latest: item.member === false && !item.partial ? undefined : latestChannel.get(item.id) }];
    })
  ].sort((a, b) => (filter === 'all' ? Number(pins.includes(b.key)) - Number(pins.includes(a.key)) : 0) ||
    (b.kind === 'channel' ? roomActivity(b.item, b.latest) : b.latest?.timestamp ?? 0) -
    (a.kind === 'channel' ? roomActivity(a.item, a.latest) : a.latest?.timestamp ?? 0) || (b.latest?.id ?? 0) - (a.latest?.id ?? 0));

  const resultTitle = starredView ? 'Избранное' : 'Результаты поиска';
  const threadName = target?.kind === 'direct' ? conversationTitle(target.conversation)
    : channel ? parentChannel?.name ?? channel.name : target?.kind === 'contact' ? target.person.display_name : undefined;
  const title = searchOpen && (starredView || !threadName) ? resultTitle : threadName;
  const composerTarget = !searchOpen && target && (target.kind !== 'channel' || channel && channel.member !== false && topic !== undefined) ? target : undefined;
  const composerKey = composerTarget && chatKey(composerTarget);
  const openThread = searchOpen || Boolean(composerTarget || channel);
  const activeMenu = channel ? parentChannel ? { parent: parentChannel, topic: channel.name, child: channel }
    : channel.kind !== 'group' && topic !== undefined ? { parent: channel, topic } : channel
    : target?.kind === 'direct' ? conversations.get(target.conversation.key) ?? target : undefined;
  const loadingRows = !rows.length && !offline && (feed.busy || connection === 'connecting');

  function closeRoomDetails() {
    setRoomDetails(current => current === roomDetails ? undefined : current);
    if (roomDetails) roomDrafts.current.delete(roomDetails.id);
    requestAnimationFrame(() => {
      if (document.querySelector('.chat-room-panel')) return;
      const original = roomDetails?.trigger;
      (original?.isConnected && original.getClientRects().length ? original : threadTitle.current ?? searchField.current)
        ?.focus({ preventScroll: true });
    });
  }

  function closeSearch() {
    searchNavigation.current++;
    setSearchOpen(false);
    setSearchPosition(undefined);
    setStarredView(false);
    setHeaderSearchOpen(false);
    setSearchScope(undefined);
    setSearch('');
    setFocus(undefined);
    requestAnimationFrame(() => (target ? headerSearchButton.current ?? threadTitle.current : searchField.current)?.focus({ preventScroll: true }));
  }

  function showResults(query: string, starred: boolean, trigger?: HTMLElement) {
    if (!starred && !(currentSearchScope || searchScope)) return;
    searchNavigation.current++;
    restore.current = false;
    setSearchPosition(undefined);
    setSearch(query);
    setStarredView(starred);
    setSearchScope(starred ? undefined : searchScope ?? currentSearchScope);
    if (trigger) setHeaderSearchOpen(false);
    setSearchOpen(true);
    setSearchRefresh(value => value + 1);
    if (trigger) showDetail(trigger);
  }

  function toggleHeaderSearch() {
    if (headerSearchOpen) {
      if (searchOpen && !starredView) closeSearch();
      else {
        setHeaderSearchOpen(false);
        headerSearchButton.current?.focus({ preventScroll: true });
      }
    } else {
      setHeaderSearchOpen(true);
      requestAnimationFrame(() => headerSearchField.current?.focus({ preventScroll: true }));
    }
  }

  const closeMenu = useCallback(() => {
    setMenu(current => { current?.trigger.focus({preventScroll: true}); return undefined; });
  }, []);
  const changedRoom = () => setRoomsRevision(value => value + 1);
  const menuItem = menu?.item;
  const actions: ChatAction[] = [];
  function addPinAction(key: string) {
    actions.push({label: pins.includes(key) ? 'Открепить' : 'Закрепить', run: () => togglePin(key)});
  }
  function addReadAction(scope: object) {
    actions.push({label: 'Пометить прочитанным', run: () => {
      void request('/chat/read-scope', 'POST', scope).then(() => setUnreadRefresh(value => value + 1)).catch(fail);
    }});
  }
  if (menuItem && 'parent' in menuItem) {
    addPinAction(topicPinKey(menuItem.parent.id, menuItem.topic, menuItem.child?.id));
    addReadAction({ channelId: menuItem.child?.id ?? menuItem.parent.id, topic: menuItem.child ? '' : menuItem.topic });
  } else if (menuItem && 'anchor' in menuItem) {
    addPinAction(pinKey(menuItem));
    addReadAction({ anchor: menuItem.anchor });
    if (!isGroup(menuItem.conversation)) actions.push({ label: 'Удалить чат', danger: true, run: () => setLeaving(menuItem) });
  } else if (menuItem) {
    if (menuItem.member !== false || menuItem.partial) addPinAction('channel:' + menuItem.id);
    if (menuItem.member !== false && !menuItem.independentTopics) addReadAction({ channelId: menuItem.id });
    if (menuItem.canManage || menuItem.member !== false) actions.push({label: menuItem.canManage ? 'Управление' : 'Участники', run: () => {
      if (menu) setRoomDetails({ id: menuItem.id, trigger: menu.trigger });
    }});
    if (menuItem.member !== false) actions.push({label: menuItem.kind === 'group' ? 'Покинуть группу' : 'Покинуть канал',
      danger: true, run: () => setLeaving(menuItem)});
  }

  const applyClearance = useCallback(({ conversation, through }: ClearedChat) => {
    if (!/^\d+(,\d+)?$/.test(conversation) || !Number.isSafeInteger(through) || through <= 0) return;
    setClearances(known => ({ ...known, [conversation]: Math.max(known[conversation] ?? 0, through) }));
    setAccess(value => value + 1);
    setUnreadRefresh(value => value + 1);
    if (target?.kind === 'direct' && target.conversation.key === conversation && target.anchor <= through) {
      restore.current = false;
      savePreference(selectionKey, null);
      drafts.current.delete(chatKey(target));
      setTarget(undefined);
      setDetail(false);
      setSearchScope(undefined);
      setSearchPosition(undefined);
      setSearchOpen(false);
      setHeaderSearchOpen(false);
      setFocus(undefined);
    }
  }, [target, selectionKey]);

  useEffect(() => {
    function clearedElsewhere(event: StorageEvent) {
      if (event.key !== clearedEventKey || !event.newValue) return;
      const state = preference<ClearedChat>(clearedEventKey);
      if (state && typeof state.conversation === 'string') applyClearance(state);
    }
    window.addEventListener('storage', clearedElsewhere);
    return () => window.removeEventListener('storage', clearedElsewhere);
  }, [clearedEventKey, applyClearance]);

  async function leaveRoom() {
    if (!leaving || leavingBusy) return;
    setLeavingBusy(true);
    try {
      if ('anchor' in leaving) {
        const cleared = await request<ClearedChat>(`/chat/direct/${leaving.anchor}/clear`, 'POST', {});
        applyClearance(cleared);
        savePreference(clearedEventKey, cleared);
        setLeaving(undefined);
        return;
      }
      await request('/channels/' + leaving.id + '/leave', 'POST', {});
      setTarget(current => current?.kind === 'channel' && current.id === leaving.id ? undefined : current);
      setChannels(current => current.filter(room => room.id !== leaving.id));
      setIncoming(current => current.filter(message => message.channel_id !== leaving.id));
      setCatalog(current => current.filter(message => message.channel_id !== leaving.id));
      setAccess(value => value + 1);
      setLeaving(undefined);
    } catch (error) { fail(error); }
    finally { setLeavingBusy(false); }
  }

  return <section className="chats fjord-chat">
    <h2 className="sr-only">Чаты</h2>
    {connection !== 'ready' && <Feedback>{offline ? 'Восстанавливаем соединение…' : 'Подключаемся к чату…'}</Feedback>}
    <div className={'panel chat-layout' + (detail && openThread ? ' chat-detail-open' : '') + (details ? ' chat-room-open' : '')}>
      <aside className="chat-navigation" aria-label="Диалоги">
        <div className="chat-tools">
          <div className="chat-tools-row">
            <div role="search" className="chat-search">
              <SearchField ref={searchField} label="Поиск чатов" name="query" maxLength={100}
                value={listQuery} onChange={event => {
                  setListQuery(event.target.value);
                  setCollapsedMatches(new Set());
                }} />
            </div>
            <button type="button" className="icon-button secondary" aria-label="Избранное" title="Избранное"
              aria-pressed={searchOpen && starredView} disabled={sending} onClick={event => {
                if (searchOpen && starredView) closeSearch();
                else showResults('', true, event.currentTarget);
              }}><Icon name="star" /></button>
            <button className="icon-button secondary" type="button" aria-label="Новый чат" title="Новый чат"
              disabled={sending} onClick={() => {changedRoom(); setCreating(true);}}><Icon name="plus" /></button>
          </div>
          <div className="workspace-filters chat-tabs" role="group" aria-label="Тип чата">
            {filters.map(([id, name]) => <button key={id} className="secondary" type="button" aria-pressed={filter === id}
              onClick={() => setFilter(id)}>{name}</button>)}
          </div>
        </div>
        <div className="chat-sidebar-scroll pane-scroll" onScroll={event => {
          const pane = event.currentTarget;
          if (!query && filter !== 'channel' && pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 72) setLoadOldChats(true);
        }}>
          {loadingRows && <>
            <span className="sr-only" role="status">Загрузка списка чатов…</span>
            <div className="chat-list-skeleton" aria-hidden="true">{Array.from({ length: 5 }, (_, index) =>
              <div key={index}><span /><div><span /><span /></div></div>)}</div>
          </>}
          <ul className="chat-rows" aria-label="Беседы и каналы">
            {rows.map(row => {
              const pinned = filter === 'all' && pins.includes(row.key);
              const childForTopic = (name: string) => row.kind === 'channel' ? row.children.find(room => topicKey(room.name) === topicKey(name)) : undefined;
              return row.kind === 'direct' ? <DirectEntry key={row.key} item={row.item} pinned={pinned} disabled={sending}
                menu={(trigger, point) => setMenu({item: row.item, trigger, point})}
                active={!searchOpen && target?.kind === 'direct' && target.conversation.key === row.item.conversation.key}
                unread={unread?.direct[row.item.conversation.key] ?? 0} choose={button => show(row.item, button)} />
                : <ChannelEntry key={row.key} channel={row.item} pinned={pinned} disabled={sending}
                  expanded={row.reveal ? !collapsedMatches.has(row.item.id) : expanded.has(row.item.id)}
                  menu={(trigger, point) => setMenu({item: row.item, trigger, point})}
                  topicPinned={name => pins.includes(topicPinKey(row.item.id, name, childForTopic(name)?.id))}
                  topicMenu={(name, trigger, point) => setMenu({item: { parent: row.item, topic: name, child: childForTopic(name) }, trigger, point})}
                  available={row.available}
                  active={!searchOpen && target?.kind === 'channel' ? parentChannel?.id === row.item.id && channel
                    ? { kind: 'channel', id: row.item.id, topic: channel.name } : target.id === row.item.id ? target : undefined : undefined}
                  latest={row.latest} unread={row.item.independentTopics ? row.children.map(child => ({
                    name: child.name, count: unread?.channels.find(item => item.id === child.id)?.topics.reduce((total, item) => total + item.count, 0) ?? 0
                  })) : unread?.channels.find(channel => channel.id === row.item.id)?.topics ?? []}
                  revision={roomsRevision} request={request} fail={fail}
                  toggle={trigger => {
                    if (sending) return;
                    if (row.item.member === false && !row.item.partial || row.item.kind === 'group') show({kind: 'channel', id: row.item.id,
                      topic: row.item.member === false ? undefined : ''}, trigger);
                    else (row.reveal ? setCollapsedMatches : setExpanded)(current => {
                      const next = new Set(current);
                      if (next.has(row.item.id)) next.delete(row.item.id);
                      else next.add(row.item.id);
                      return next;
                    });
                  }}
                  choose={(value, button) => {
                    if (value === null) setNewTopic(current => current?.id === row.item.id ? undefined :
                      { id: row.item.id, trigger: button, name: topicDrafts.current.get(row.item.id) ?? '' });
                    else {
                      const child = childForTopic(value);
                      if (!row.item.independentTopics || child) {
                        setExpanded(current => new Set([...current, row.item.id]));
                        show({kind: 'channel', id: child?.id ?? row.item.id, topic: child ? '' : value}, button);
                      }
                    }
                  }} topicForm={newTopic?.id === row.item.id ? <CreateTopic id={newTopic.id} name={newTopic.name} request={request}
                    change={name => { topicDrafts.current.set(newTopic.id, name); setNewTopic({ ...newTopic, name }); }}
                    close={discard => {
                      if (discard) topicDrafts.current.delete(newTopic.id);
                      setNewTopic(undefined);
                      newTopic.trigger.focus({ preventScroll: true });
                    }} created={(name, topicId) => {
                      topicDrafts.current.delete(newTopic.id);
                      if (topicId) setChannels(items => items.some(item => item.id === topicId) ? items : [...items, { id: topicId,
                        name, parentId: row.item.id, parentName: row.item.name, kind: 'group', private: true, managed: true, canManage: true,
                        avatar: row.item.avatar }]);
                      show({ kind: 'channel', id: topicId ?? newTopic.id, topic: topicId ? '' : name }, newTopic.trigger);
                      setNewTopic(undefined);
                      changedRoom();
                      requestAnimationFrame(() => threadTitle.current?.focus({ preventScroll: true }));
                    }} /> : undefined} />;
            })}
          </ul>
          {legacyTopics.loading && !rows.length && <Feedback>Поиск по темам…</Feedback>}
          {legacyTopics.incomplete && <Feedback tone="error">Часть тем временно недоступна.</Feedback>}
          {!offline && !loadingRows && !legacyTopics.loading && !legacyTopics.incomplete && !rows.length &&
            <Feedback tone="empty">{query ? 'Чаты не найдены.' : 'Чатов пока нет.'}</Feedback>}
          {!query && filter !== 'channel' && <OlderAtEnd page={feed} />}
        </div>
      </aside>

      <section className="chat-thread" aria-label={searchOpen ? resultTitle : parentChannel ? 'Канал ' + parentChannel.name : channel ?
        (channel.kind === 'group' ? 'Группа ' : 'Канал ') + channel.name : 'Переписка'}>
        {title && <header className="thread-head">
          <button className="icon-button secondary chat-back" type="button" aria-label="Назад к списку чатов"
            onClick={showList}><Icon name="back" /></button>
          {!(searchOpen && starredView) && target && <RoomAvatar name={title} avatar={channel?.avatar} />}
          <div className="thread-name">
            <h3 ref={threadTitle} tabIndex={-1}>{!searchOpen && channel && (!parentChannel?.partial || parentChannel.canManage) ?
              <button className="thread-room-title" type="button" aria-expanded={details?.id === (parentChannel?.id ?? channel.id)}
                onClick={event => setRoomDetails({ id: parentChannel?.id ?? channel.id, trigger: event.currentTarget })}>{title}</button> : title}</h3>
            {!(searchOpen && starredView) && channel && <div className="thread-subtitle">
              {parentChannel ? <button className="thread-room-title" type="button" aria-expanded={details?.id === channel.id}
                onClick={event => setRoomDetails({ id: channel.id, trigger: event.currentTarget })}>{channel.name}</button>
                : <span>{channel.member === false ? 'Управление' : channel.kind === 'group' ? 'Группа' :
                  topic !== undefined ? topic || 'Общий чат' : 'Канал'}</span>}
            </div>}
            {!(searchOpen && starredView) && target?.kind === 'direct' && <span className="meta">{isGroup(target.conversation) ? 'Группа' : 'Личная беседа'}</span>}
          </div>
          {(searchOpen && starredView || currentSearchScope) && <button ref={headerSearchButton} type="button" className="secondary icon-button"
            aria-label={searchOpen && starredView ? 'Поиск в избранном' : 'Поиск по сообщениям'}
            aria-expanded={headerSearchOpen} aria-controls="thread-search" disabled={sending} onClick={toggleHeaderSearch}><Icon name="search" /></button>}
          {!searchOpen && activeMenu && <button className="secondary icon-button chat-thread-menu" type="button"
            aria-label="Действия чата" aria-haspopup="menu" aria-expanded={Boolean(menu?.toggle)} disabled={sending} onClick={event => {
              if (menu?.toggle) closeMenu(); else setMenu({item: activeMenu, trigger: event.currentTarget, toggle: true});
            }}><Icon name="more" /></button>}
          {searchOpen && <button className="secondary chat-close-search" type="button" onClick={closeSearch}
            aria-label={target ? 'Вернуться в чат' : 'Закрыть поиск'}>
            <Icon name="close" /><span>{target ? 'Вернуться в чат' : 'Закрыть поиск'}</span>
          </button>}
          {!searchOpen && searchPosition && <button className="secondary" type="button" onClick={() => {
            setSearchOpen(true);
            setHeaderSearchOpen(!starredView || Boolean(search));
          }}>К результатам</button>}
        </header>}
        {(searchOpen && starredView || currentSearchScope) && <form id="thread-search" className="chat-header-search" hidden={!headerSearchOpen}
          key={searchOpen && starredView ? 'favorites' : target && chatKey(target)} onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); toggleHeaderSearch(); }
        }} onSubmit={event => {
          event.preventDefault();
          const value = String(new FormData(event.currentTarget).get('thread-query') ?? '').trim();
          if (value || searchOpen && starredView) showResults(value, searchOpen && starredView);
        }}><SearchField ref={headerSearchField} name="thread-query" label={searchOpen && starredView ? 'Поиск в избранном' : 'Поиск по сообщениям'}
          maxLength={100} defaultValue={search} submit={{ disabled: sending }} /></form>}
        {searchOpen ? <ChatMessages key={'search:' + searchRefresh} messages={found} channels={channels} open={(message, top) => void openMessage(message, top)}
          returnPosition={searchPosition} page={resultPage} activity={{ request, fail, update: (items, stars) => {
            if (starredView && stars && items.some(item => !item.starred)) threadTitle.current?.focus({ preventScroll: true });
            updateActivity(items, stars);
          } }}>
          {!offline && !found.length && <Feedback tone={resultPage.busy ? 'info' : 'empty'}>
            {resultPage.busy ? 'Загрузка…' : starredView && !search ? 'Здесь будут сообщения из избранного.' : 'Ничего не найдено.'}</Feedback>}
        </ChatMessages> : <ChatMessages key={'messages:' + composerKey + ':' + (focus ?? '')} messages={messages} channels={channels}
          focus={focus} read={readKey && history.loaded ? markVisible : undefined} page={composerTarget && history}
          activity={{ request, fail, update: updateActivity }} notices={notices}>
          {!openThread && <div className="chat-no-target"><Feedback tone="empty">Выберите чат</Feedback></div>}
          {channel?.member === false && <div className="chat-no-target"><Feedback tone="empty">Для переписки требуется членство.</Feedback></div>}
          {channel && channel.member !== false && !composerTarget && <div className="chat-no-target"><Feedback tone="empty">Выберите тему.</Feedback></div>}
          {history.busy && !messages.length && !offline && <Feedback>Загрузка переписки…</Feedback>}
        </ChatMessages>}
        {composerTarget && composerKey && <Composer key={'composer:' + composerKey} target={composerTarget} request={request}
          fail={fail} clearError={clearError} onSent={sent} setSending={setSending} initialDraft={drafts.current.get(composerKey)}
          saveDraft={draft => {
            if (draft.content || draft.files.length) drafts.current.set(composerKey, draft);
            else drafts.current.delete(composerKey);
          }} />}
      </section>
      {details && <RoomDetails key={details.id} room={details} people={people} userId={userId} request={request}
        close={closeRoomDetails} changed={changedRoom} drafts={roomDrafts.current}
        topics={details.independentTopics && details.canManage ? rooms.filter(topic => topic.parentId === details.id) : undefined}
        openTopic={(id, trigger) => setRoomDetails({ id, trigger })} />}
    </div>
    {menu && actions.length > 0 && <ChatMenu menu={menu} actions={actions} close={closeMenu} />}
    {creating && <CreateRoom people={people.filter(person => person.id !== userId)} management={management} request={request}
      close={() => setCreating(false)} created={(id, kind, name, avatar, firstTopic, topicId, arrival) => {
        setCreating(false);
        setChannels(items => {
          const next = new Map(items.map(item => [item.id, item]));
          const current = next.get(id);
          if (!current) next.set(id, {id, kind, name, avatar, private: true, managed: true, canManage: true, independentTopics: Boolean(topicId), arrival});
          else if (arrival && !current.arrival) next.set(id, { ...current, arrival });
          if (topicId && firstTopic && !next.has(topicId)) next.set(topicId, {id: topicId, kind: 'group', name: firstTopic, avatar,
            private: true, managed: true, canManage: true, parentId: id, parentName: name});
          return [...next.values()];
        });
        setExpanded(ids => new Set([...ids, id]));
        setFilter('all');
        setListQuery('');
        show({kind: 'channel', id: topicId ?? id, topic: kind === 'group' || topicId ? '' : firstTopic});
        changedRoom();
      }} />}
    {leaving && <Dialog title={'anchor' in leaving ? 'Удалить чат?' : leaving.kind === 'group' ? 'Покинуть группу?' : 'Покинуть канал?'}
      close={() => {if (!leavingBusy) setLeaving(undefined);}}>
      <p>{'anchor' in leaving ? `Переписка с ${conversationTitle(leaving.conversation)} будет удалена только у вас. У собеседника история сохранится.`
        : `${leaving.name}. После выхода история и вложения будут недоступны.`}</p>
      <div className="actions"><button className="secondary" type="button" disabled={leavingBusy} onClick={() => setLeaving(undefined)}>Отмена</button>
        <button className="secondary danger" type="button" disabled={leavingBusy} onClick={() => void leaveRoom()}>
          {'anchor' in leaving ? 'Удалить чат' : 'Покинуть'}</button></div>
    </Dialog>}
  </section>;
}

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ChannelManagement } from './channel-management';
import { merge, messageUrl, useMessagePage, type Conversation, type Message, type Request } from './chat-history';
import { Avatar, Badge, Feedback, Icon } from './ui';
import './fjord-chat.css';

type Person = { id: string; display_name: string; chat_ready: boolean; director: boolean };
type Channel = { id: number; name: string; private: boolean };
type DirectChat = { kind: 'direct'; anchor: number; conversation: Conversation; latest?: Message };
type ChannelChat = { kind: 'channel'; id: number; topic?: string; create?: boolean };
type ChatTarget = DirectChat | ChannelChat | { kind: 'new' };
type PendingMessage = { payload: string; files: File[]; key: string };
const api = '/api/v1';
const maxAttachments = 5;
const mebibyte = 1024 * 1024;
const maxAttachmentBytes = 100 * mebibyte;
const fileSizeFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

const timeLabel = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const dayLabel = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });

function messageDate({ timestamp }: Message) {
  if (timestamp == null) return;
  const date = new Date(timestamp * 1000);
  if (!Number.isNaN(date.getTime())) return date;
}
function conversationTitle(conversation: Conversation) {
  const others = conversation.other_participants ?? conversation.participants;
  return others.join(', ') || 'Избранное';
}

function conversationKind(conversation: Conversation) {
  return conversation.participants.length > 2 ? 'Группа' : 'Личная беседа';
}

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
      aria-label="Добавить файлы" aria-describedby="chat-file-limits" title="Добавить файлы"><Icon name="clip" /></button>
    <input ref={input} aria-label="Файлы" type="file" multiple accept=".pdf,.docx,.xlsx,.pptx,.txt,.md" hidden disabled={disabled}
      onChange={event => {
        change([...files, ...Array.from(event.currentTarget.files ?? [])]);
        event.currentTarget.value = '';
      }} />
    <small id="chat-file-limits">До 5 файлов, всего до 100 МиБ. PDF, DOCX, XLSX, PPTX, TXT и MD.</small>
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

function ChatMessages({ messages, channels, showConversation = false, focus, open, mark, children }: { messages: Message[];
  channels: Channel[]; showConversation?: boolean; focus?: number; open?: (message: Message) => void;
  mark?: (message: Message) => void; children?: React.ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLDivElement>(null);
  const nearEnd = useRef(true);
  const hasFocus = messages.some(message => message.id === focus);
  const latest = messages.at(-1)?.id;
  useLayoutEffect(() => {
    if (!open && focus === undefined && list.current && nearEnd.current) list.current.scrollTop = list.current.scrollHeight;
  }, [latest, open, focus]);
  useEffect(() => {
    if (focused.current) {
      focused.current.focus({ preventScroll: true });
      const pane = list.current;
      if (pane) pane.scrollTop += focused.current.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 3;
    }
  }, [focus, hasFocus]);
  return <div className="chat-history pane-scroll" ref={list} tabIndex={0} role="region" aria-label="История сообщений" onScroll={event => {
    const pane = event.currentTarget;
    nearEnd.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
  }}>
    {children}
    {!!messages.length && <ul className="message-list" aria-label="Сообщения">{messages.map((message, index) => {
      const date = messageDate(message);
      const day = date && dayLabel.format(date);
      const previous = index > 0 ? messageDate(messages[index - 1]) : undefined;
      const channel = showConversation ? channels.find(item => item.id === message.channel_id) : undefined;
      return <li key={message.id} className={message.is_own ? 'message-item message-own' : 'message-item'}>
        {day && (!previous || dayLabel.format(previous) !== day) &&
          <div className="chat-day"><time dateTime={date!.toISOString()}>{day}</time></div>}
        <div className="message-row" data-message-id={message.id} ref={message.id === focus ? focused : undefined}
          tabIndex={message.id === focus ? -1 : undefined}>
          {!message.is_own && <Avatar name={message.sender} />}
          <div className="message-bubble">
            {!message.is_own && <strong className="message-author">{message.sender}</strong>}
            {showConversation && message.conversation && <span className="meta">{conversationTitle(message.conversation)}</span>}
            {channel && <span className="meta">{channel.name} <span className="chat-message-topic">{message.topic || 'Общий чат'}</span></span>}
            {message.content.trim() && <p className="content">{message.content}</p>}
            {message.files.map(file => <a key={file} href={`${api}/messages/${message.id}/files/${file}`}>
              {message.file_names?.[file - 1] ?? `Скачать вложение ${file}`}
            </a>)}
            {date && <time className="message-time" dateTime={date.toISOString()}>{timeLabel.format(date)}</time>}
            {(open || (mark && message.unread)) && <div className="actions">
              {open && <button className="secondary" type="button" onClick={() => open(message)}>Открыть сообщение</button>}
              {mark && message.unread && <button className="secondary" type="button" onClick={() => mark(message)}>Отметить прочитанным</button>}
            </div>}
          </div>
        </div>
      </li>;
    })}</ul>}
  </div>;
}

function OlderMessages({ page }: { page: ReturnType<typeof useMessagePage> }) {
  return page.hasOlder && <button className="secondary" type="button" disabled={page.busy}
    onClick={() => void page.older()}>Загрузить предыдущие</button>;
}

function ChannelEntry({ channel, expanded, active, latest, request, fail, toggle, choose }: {
  channel: Channel; expanded: boolean; active?: ChannelChat; latest?: number; request: Request;
  fail: (error: unknown) => void; toggle: (button: HTMLButtonElement) => void; choose: (topic: string | null, button: HTMLButtonElement) => void;
}) {
  const [topics, setTopics] = useState<string[]>();
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    void request<string[]>('/channels/' + channel.id + '/topics')
      .then(items => { if (current) setTopics(items); })
      .catch(error => { if (current) fail(error); });
    return () => { current = false; };
  }, [channel.id, expanded, latest, request, fail]);
  const listId = 'channel-topics-' + channel.id;
  return <li>
    <button className="chat-row" type="button" aria-label={channel.name} aria-expanded={expanded}
      aria-controls={listId} onClick={event => toggle(event.currentTarget)}>
      <Avatar name={channel.name} />
      <span className="chat-row-text">
        <strong>{channel.name}</strong>
        {channel.private && <small>Закрытый канал</small>}
      </span>
      <span className="chat-chevron"><Icon name="chevron" /></span>
    </button>
    <ul className="chat-topics" id={listId} hidden={!expanded}>
      {topics === undefined && <li><small role="status">Загрузка тем…</small></li>}
      {topics?.map(topic => <li key={topic}>
        <button className="chat-topic-row" type="button" aria-current={active?.topic === topic && !active.create ? 'page' : undefined}
          onClick={event => choose(topic, event.currentTarget)}>{topic || 'Общий чат'}</button>
      </li>)}
      <li className="chat-new-topic-mobile"><button className="chat-topic-row" type="button" onClick={event => choose(null, event.currentTarget)}>Новая тема</button></li>
    </ul>
  </li>;
}

function Composer({ target, people, userId, request, fail, clearError, onSent, setSending }: {
  target: ChatTarget; people: Person[]; userId: string; request: Request;
  fail: (error: unknown) => void; clearError: () => void;
  onSent: (id: number, topic?: string) => Promise<void>; setSending: (sending: boolean) => void;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<PendingMessage>(null);
  const available = target.kind === 'new' ? people.filter(person => person.chat_ready && person.id !== userId) : [];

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
    setBusy(true);
    setSending(true);
    setNotice('');
    clearError();
    try {
      const delivery = await request<{ id: number }>(submission.path, 'POST', submission.body, submission.pending.key);
      form.reset();
      setFiles([]);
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
    <AttachmentField disabled={busy} files={files} change={items => { setFiles(items); setNotice(''); }} />
    <textarea rows={1} name="content" maxLength={4000} disabled={busy} aria-label="Сообщение" placeholder="Сообщение…" />
    <button className="icon-button chat-send" disabled={busy || (target.kind === 'new' && !available.length)}
      aria-label="Отправить сообщение" title="Отправить сообщение"><Icon name="send" /></button>
    {notice && <small className="chat-composer-status" role="status">{notice}</small>}
  </form>;
}

export function Chats({ people, userId, request, fail, clearError }: {
  people: Person[]; userId: string; request: Request; fail: (error: unknown) => void; clearError: () => void;
}) {
  const [incoming, setIncoming] = useState<Message[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [target, setTarget] = useState<ChatTarget>();
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [detail, setDetail] = useState(false);
  const [focus, setFocus] = useState<Message>();
  const [results, setResults] = useState<'search' | 'unread'>();
  const [search, setSearch] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const [unreadRefresh, setUnreadRefresh] = useState(0);
  const [access, setAccess] = useState(0);
  const [connection, setConnection] = useState<'connecting' | 'ready' | 'reconnecting'>('connecting');
  const [sending, setSending] = useState(false);
  const listTrigger = useRef<HTMLElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const threadTitle = useRef<HTMLHeadingElement>(null);
  const returnToResults = useRef<'search' | 'unread'>(undefined);
  const offline = connection === 'reconnecting';
  const channel = target?.kind === 'channel' ? channels.find(item => item.id === target.id) : undefined;
  const topic = target?.kind === 'channel' ? target.topic : undefined;
  const feed = useMessagePage('/messages', request, fail, refresh, access, offline);
  const direct = useMessagePage(target?.kind === 'direct' ? messageUrl('/messages', { conversation: target.anchor, around: focus?.id }) : undefined,
    request, fail, refresh, 0, offline);
  const channelPage = useMessagePage(channel && topic !== undefined ? messageUrl('/channels/' + channel.id + '/messages', { topic, around: focus?.id }) : undefined,
    request, fail, refresh, access, offline);
  const resultPage = useMessagePage(results === 'search' ? messageUrl('/messages', { q: search }) :
    results === 'unread' ? '/messages?unread=true' : undefined, request, fail,
    results === 'unread' ? unreadRefresh : searchRefresh, access, offline);

  useEffect(() => {
    let active = true;
    let revision = 0;
    let updateUnread: ReturnType<typeof setTimeout>;
    const refreshUnread = () => {
      clearTimeout(updateUnread);
      updateUnread = setTimeout(() => setUnreadRefresh(value => value + 1), 150);
    };
    const clearChannels = () => {
      revision++;
      setChannels([]);
      setIncoming(items => items.filter(message => message.channel_id === null));
      setAccess(value => value + 1);
    };
    const refreshChannels = () => {
      const version = ++revision;
      return request<Channel[]>('/channels').then(items => {
        if (!active || version !== revision) return;
        setChannels(items);
        setTarget(current => current?.kind === 'channel' && !items.some(item => item.id === current.id) ? undefined : current);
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
        if (message.unread) refreshUnread();
      });
      events.addEventListener('ready', () => {
        void refreshChannels();
        setConnection('ready');
        setRefresh(value => value + 1);
        refreshUnread();
      });
      events.addEventListener('error', reconnecting);
      events.addEventListener('channels-changed', () => {
        clearChannels();
        void refreshChannels();
        refreshUnread();
      });
      events.addEventListener('unread-changed', refreshUnread);
    };
    window.addEventListener('offline', disconnect);
    window.addEventListener('online', connect);
    if (navigator.onLine) { void refreshChannels(); connect(); }
    else reconnecting();
    return () => {
      active = false;
      clearTimeout(updateUnread);
      events?.close();
      window.removeEventListener('offline', disconnect);
      window.removeEventListener('online', connect);
    };
  }, [request, fail]);

  const recent = merge(feed.items, incoming);
  const conversations = new Map<string, DirectChat>();
  const latestChannel = new Map<number, number>();
  for (const message of [...recent].reverse()) {
    if (message.conversation && !conversations.has(message.conversation.key)) {
      conversations.set(message.conversation.key, { kind: 'direct', anchor: message.id, conversation: message.conversation, latest: message });
    }
    if (message.channel_id !== null && !latestChannel.has(message.channel_id)) latestChannel.set(message.channel_id, message.id);
  }
  if (target?.kind === 'direct' && !conversations.has(target.conversation.key)) conversations.set(target.conversation.key, target);
  const isAllowed = (message: Message) => message.channel_id === null || channels.some(item => item.id === message.channel_id);
  const visible = recent.filter(isAllowed);
  const found = resultPage.items.filter(message => isAllowed(message) && (results !== 'unread' || message.unread));
  const history = target?.kind === 'direct' ? direct : channel ? channelPage : feed;
  const messages = target?.kind === 'direct' ? merge(direct.items, focus ? [] : visible.filter(message => message.conversation?.key === target.conversation.key))
    : channel ? topic === undefined ? [] : merge(channelPage.items, focus ? [] : visible.filter(message => message.channel_id === channel.id && message.topic.toLowerCase() === topic.toLowerCase()))
    : target ? [] : visible;

  function showDetail(trigger?: HTMLElement) {
    if (trigger) listTrigger.current = trigger;
    setDetail(true);
    if (matchMedia('(width < 48rem)').matches) {
      requestAnimationFrame(() => threadTitle.current?.focus({ preventScroll: true }));
    }
  }

  function show(next: ChatTarget | undefined, button?: HTMLButtonElement, mobileDetail = true) {
    returnToResults.current = undefined;
    setResults(undefined);
    setFocus(undefined);
    setTarget(next);
    if (mobileDetail) showDetail(button);
    else setDetail(false);
  }

  function showList() {
    setResults(undefined);
    setDetail(false);
    requestAnimationFrame(() => {
      const previous = listTrigger.current;
      (previous?.isConnected ? previous : searchField.current)?.focus({ preventScroll: true });
    });
  }

  function toggleChannel(item: Channel, button: HTMLButtonElement) {
    const open = expanded.has(item.id);
    const next = new Set(expanded);
    if (open) next.delete(item.id);
    else next.add(item.id);
    setExpanded(next);
    if (!open && (target?.kind !== 'channel' || target.id !== item.id || results)) show({ kind: 'channel', id: item.id }, button, false);
  }

  async function markAsRead(message: Message) {
    await request('/messages/' + message.id + '/read', 'POST');
    setUnreadRefresh(value => value + 1);
  }

  async function openMessage(message: Message) {
    try {
      const current = await request<Message>('/messages/' + message.id);
      if (current.unread) await markAsRead(current);
      returnToResults.current = results;
      if (current.channel_id !== null) {
        const channelId = current.channel_id;
        setExpanded(ids => new Set([...ids, channelId]));
        setTarget({ kind: 'channel', id: channelId, topic: current.topic });
      } else if (current.conversation) setTarget({ kind: 'direct', anchor: current.id, conversation: current.conversation });
      setFocus(current);
      setResults(undefined);
      setDetail(true);
    } catch (error) { fail(error); }
  }

  async function sent(id: number, sentTopic?: string) {
    if (target?.kind === 'channel' && target.create && sentTopic) {
      setTarget({ kind: 'channel', id: target.id, topic: sentTopic });
    } else if (target?.kind === 'new') {
      const delivered = await request<Message>('/messages/' + id);
      if (delivered.conversation) setTarget({ kind: 'direct', anchor: delivered.id, conversation: delivered.conversation, latest: delivered });
    }
  }

  const title = results === 'unread' ? 'Непрочитанные сообщения' : results === 'search' ? 'Результаты поиска'
    : target?.kind === 'direct' ? conversationTitle(target.conversation) : channel ? channel.name
    : target?.kind === 'new' ? 'Новый чат' : 'Все сообщения';
  const composerTarget = !results && target && (target.kind !== 'channel' || channel && (topic !== undefined || target.create)) ? target : undefined;
  const composerKey = target?.kind === 'direct' ? target.conversation.key : channel ? channel.id + ':' + (topic ?? 'new') : 'new';
  const showEmpty = !offline && !results && !messages.length && !history.busy && !composerTarget && !target;

  return <section className="chats fjord-chat">
    <h2 className="sr-only">Чаты</h2>
    {connection !== 'ready' && <Feedback>{offline ? 'Восстанавливаем соединение…' : 'Подключаемся к чату…'}</Feedback>}
    <div className={'panel chat-layout' + (detail ? ' chat-detail-open' : '')}>
      <aside className="chat-navigation" aria-label="Диалоги">
        <div className="chat-tools">
          <div className="chat-tools-row">
            <form role="search" className="chat-search" onSubmit={event => {
              event.preventDefault();
              const query = String(new FormData(event.currentTarget).get('query') ?? '').trim();
              if (query) {
                setSearch(query);
                setResults('search');
                setSearchRefresh(value => value + 1);
                showDetail(searchField.current ?? undefined);
              }
            }}>
              <input ref={searchField} aria-label="Поиск по сообщениям" type="search" name="query" maxLength={100} required placeholder="Поиск в чатах" />
              <button className="icon-button secondary" type="submit" aria-label="Найти" title="Найти"><Icon name="search" /></button>
            </form>
            <button className="icon-button secondary" type="button" aria-label="Новый чат" title="Новый чат"
              disabled={sending} onClick={event => show({ kind: 'new' }, event.currentTarget)}><Icon name="plus" /></button>
          </div>
          <div className="chat-tabs">
            <button className="secondary" type="button" aria-pressed={!results && !target} onClick={event => show(undefined, event.currentTarget)}>
              Все сообщения
            </button>
            <button className="secondary" type="button" aria-pressed={results === 'unread'}
              onClick={event => { setResults('unread'); showDetail(event.currentTarget); }}>Непрочитанные</button>
          </div>
        </div>
        <div className="chat-sidebar-scroll pane-scroll">
          <ul className="chat-rows" aria-label="Беседы и каналы">
            {[...conversations.values()].map(item => {
              const name = conversationTitle(item.conversation);
              const kind = conversationKind(item.conversation);
              const date = item.latest && messageDate(item.latest);
              return <li key={item.conversation.key}>
                <button className="chat-row" type="button" aria-label={kind + ': ' + name} disabled={sending}
                  aria-current={!results && target?.kind === 'direct' && target.conversation.key === item.conversation.key ? 'page' : undefined}
                  onClick={event => show(item, event.currentTarget)}>
                  <Avatar name={name} />
                  <span className="chat-row-text">
                    <strong>{name}</strong>
                    {item.latest && <small>{item.latest.sender}: {item.latest.content.trim() ||
                      (item.latest.files.length ? 'Вложение' : 'Сообщение')}</small>}
                  </span>
                  {date && <time dateTime={date.toISOString()} title={dayLabel.format(date)}>{timeLabel.format(date)}</time>}
                </button>
              </li>;
            })}
            {channels.map(item => <ChannelEntry key={access + ':' + item.id} channel={item} expanded={expanded.has(item.id)}
              active={!results && target?.kind === 'channel' && target.id === item.id ? target : undefined}
              latest={latestChannel.get(item.id)} request={request} fail={fail}
              toggle={button => { if (!sending) toggleChannel(item, button); }}
              choose={(value, button) => {
                if (!sending) show({ kind: 'channel', id: item.id, topic: value ?? undefined, create: value === null }, button);
              }} />)}
          </ul>
          {!offline && !feed.busy && !conversations.size && !channels.length && <Feedback tone="empty">Бесед пока нет.</Feedback>}
          {feed.hasOlder && <div className="chat-older-conversations"><button className="secondary" type="button"
            disabled={feed.busy} onClick={() => void feed.older()}>Загрузить ранние беседы</button></div>}
          <ChannelManagement people={people} request={request} fail={fail} />
        </div>
      </aside>

      <section className="chat-thread" aria-label={results === 'unread' ? 'Непрочитанные сообщения' :
        results === 'search' ? 'Результаты поиска' : channel ? 'Канал ' + channel.name : 'Переписка'}>
        <header className="thread-head">
          <button className="icon-button secondary chat-back" type="button" aria-label="Назад к списку чатов"
            onClick={showList}><Icon name="back" /></button>
          {!results && (channel || target?.kind === 'direct') && <Avatar name={title} />}
          <div className="thread-name">
            <h3 ref={threadTitle} tabIndex={-1}>{title}</h3>
            {!results && channel && <div className="thread-subtitle">
              {topic !== undefined && <span>{topic || 'Общий чат'}</span>}
              {channel.private && <Badge>Закрытый канал</Badge>}
            </div>}
            {!results && target?.kind === 'direct' && <span className="meta">{conversationKind(target.conversation)}</span>}
          </div>
          {channel && target?.kind === 'channel' && !results && !target.create && <button className="secondary new-topic" type="button"
            disabled={sending} onClick={() => show({ kind: 'channel', id: channel.id, create: true })}>Новая тема</button>}
          {results && <button className="secondary" type="button" onClick={() => setResults(undefined)}>Вернуться в чат</button>}
          {!results && returnToResults.current && <button className="secondary" type="button" onClick={() => {
            setResults(returnToResults.current);
            returnToResults.current = undefined;
          }}>К результатам</button>}
        </header>
        {results ? <ChatMessages key={results} messages={found} channels={channels} showConversation open={message => void openMessage(message)}
          mark={results === 'unread' ? message => void markAsRead(message).catch(fail) : undefined}>
          {!offline && !found.length && <Feedback tone={resultPage.busy ? 'info' : 'empty'}>{resultPage.busy ? 'Загрузка…'
            : results === 'unread' ? 'Нет непрочитанных сообщений.' : 'Ничего не найдено.'}</Feedback>}
          <OlderMessages page={resultPage} />
        </ChatMessages> : <ChatMessages key={'messages:' + composerKey} messages={messages} channels={channels}
          showConversation={!target} focus={focus?.id}>
          {focus && <button className="secondary" type="button" onClick={() => setFocus(undefined)}>К новым сообщениям</button>}
          {(!target || target.kind === 'direct' || topic !== undefined) && <OlderMessages page={history} />}
          {showEmpty && <Feedback tone="empty">Доступных сообщений пока нет.</Feedback>}
          {channel && topic === undefined && !composerTarget && <Feedback tone="empty">Выберите тему из списка или создайте новую.</Feedback>}
          {history.busy && !messages.length && !offline && <Feedback>Загрузка переписки…</Feedback>}
        </ChatMessages>}
        {composerTarget && <Composer key={'composer:' + composerKey} target={composerTarget} people={people} userId={userId} request={request}
          fail={fail} clearError={clearError} onSent={sent} setSending={setSending} />}
      </section>
    </div>
  </section>;
}

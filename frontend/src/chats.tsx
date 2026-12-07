import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ChannelManagement } from './channel-management';
import { merge, messageUrl, useMessagePage, type Conversation, type Message, type Request } from './chat-history';
import { Avatar, Feedback, Icon } from './ui';

type Person = { id: string; display_name: string; chat_ready: boolean; director: boolean };
type Channel = { id: number; name: string; private: boolean };
type PendingMessage = { payload: string; files: File[]; key: string };
const api = '/api/v1';
const maxAttachments = 5;
const mebibyte = 1024 * 1024;
const maxAttachmentBytes = 100 * mebibyte;
const fileSizeFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

function conversationLabel({ participants }: Conversation) {
  return `${participants.length > 2 ? 'Группа' : 'Личная беседа'} · ${participants.join(', ')}`;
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
  return <div className="chat-choice">
    <button className="secondary" type="button" disabled={disabled} onClick={() => input.current?.click()}
      aria-describedby="chat-file-limits"><Icon name="clip" />Добавить файлы</button>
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
            {file.size > maxAttachmentBytes && ' · Превышен лимит'}</small>
        </div>
        <button className="secondary" type="button" disabled={disabled} aria-label={`Удалить ${file.name}`}
          onClick={() => change(files.filter((_, position) => position !== index))}>Удалить</button>
      </li>)}
    </ul>}
    {issue && <small role="status">{issue}</small>}
  </div>;
}

function ChatMessages({ messages, showConversation = false, focus, open, mark, follow = false }: { messages: Message[];
  showConversation?: boolean; focus?: number; open?: (message: Message) => void; mark?: (message: Message) => void; follow?: boolean }) {
  const list = useRef<HTMLUListElement>(null);
  const focused = useRef<HTMLLIElement>(null);
  const nearEnd = useRef(true);
  const hasFocus = messages.some(message => message.id === focus);
  const latest = messages.at(-1)?.id;
  useLayoutEffect(() => {
    if (follow && focus === undefined && list.current && nearEnd.current) list.current.scrollTop = list.current.scrollHeight;
  }, [latest, follow, focus]);
  useEffect(() => {
    if (focused.current) {
      focused.current.focus({ preventScroll: true });
      focused.current.scrollIntoView({ block: 'center' });
    }
  }, [focus, hasFocus]);
  return <ul className="entries message-list" aria-label="Сообщения" tabIndex={messages.length ? 0 : undefined} ref={list} onScroll={event => {
    const pane = event.currentTarget;
    nearEnd.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
  }}>{messages.map(message => <li key={message.id}
    data-message-id={message.id} ref={message.id === focus ? focused : undefined} tabIndex={message.id === focus ? -1 : undefined}>
    <div className="message-author"><Avatar name={message.sender} /><strong>{message.sender}</strong></div>
    {showConversation && message.conversation && <span className="meta">{conversationLabel(message.conversation)}</span>}
    {showConversation && message.channel_id !== null && <span className="meta">{message.topic || 'Общий чат'}</span>}
    {message.content.trim() && <p className="content">{message.content}</p>}
    {message.files.map(file => <a key={file} href={`${api}/messages/${message.id}/files/${file}`}>
      Скачать вложение {file}{message.file_names?.[file - 1] ? ` · ${message.file_names[file - 1]}` : ''}
    </a>)}
    {(open || (mark && message.unread)) && <div className="actions">
      {open && <button className="secondary" type="button" onClick={() => open(message)}>Открыть сообщение</button>}
      {mark && message.unread && <button className="secondary" type="button" onClick={() => mark(message)}>Отметить прочитанным</button>}
    </div>}
  </li>)}</ul>;
}

function OlderMessages({ page }: { page: ReturnType<typeof useMessagePage> }) {
  return page.hasOlder && <button className="secondary" type="button" disabled={page.busy}
    onClick={() => void page.older()}>Загрузить предыдущие</button>;
}

export function Chats({ people, userId, request, fail, clearError }: {
  people: Person[]; userId: string; request: Request; fail: (error: unknown) => void; clearError: () => void;
}) {
  const [incoming, setIncoming] = useState<Message[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [channelId, setChannelId] = useState<number>();
  const [selected, setSelected] = useState<{ anchor: number; conversation: Conversation }>();
  const [focus, setFocus] = useState<Message>();
  const [results, setResults] = useState<'search' | 'unread'>();
  const [search, setSearch] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const [unreadRefresh, setUnreadRefresh] = useState(0);
  const [access, setAccess] = useState(0);
  const [connection, setConnection] = useState<'connecting' | 'ready' | 'reconnecting'>('connecting');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const pending = useRef<PendingMessage>(null);
  const offline = connection === 'reconnecting';
  const feed = useMessagePage('/messages', request, fail, refresh, access, offline);
  const direct = useMessagePage(selected && messageUrl('/messages', { conversation: selected.anchor, around: focus?.id }),
    request, fail, refresh, 0, offline);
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
        setChannelId(id => items.some(channel => channel.id === id) ? id : undefined);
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
  const conversations = new Map<string, { anchor: number; conversation: Conversation }>();
  for (const message of [...recent].reverse()) {
    if (message.conversation && !conversations.has(message.conversation.key)) {
      conversations.set(message.conversation.key, { anchor: message.id, conversation: message.conversation });
    }
  }
  if (selected && !conversations.has(selected.conversation.key)) conversations.set(selected.conversation.key, selected);
  const channel = channels.find(item => item.id === channelId);
  const allowed = (message: Message) => message.channel_id === null || channels.some(item => item.id === message.channel_id);
  const visible = recent.filter(allowed);
  const messages = selected ? merge(direct.items, focus ? [] : visible.filter(message => message.conversation?.key === selected.conversation.key)) : visible;
  const found = resultPage.items.filter(message => allowed(message) && (results !== 'unread' || message.unread));
  const available = people.filter(person => person.chat_ready && person.id !== userId);

  async function markAsRead(message: Message) {
    await request(`/messages/${message.id}/read`, 'POST');
    setUnreadRefresh(value => value + 1);
  }

  async function openMessage(message: Message) {
    try {
      const current = await request<Message>(`/messages/${message.id}`);
      if (current.unread) await markAsRead(current);
      setFocus(current);
      setChannelId(current.channel_id ?? undefined);
      setSelected(current.conversation ? { anchor: current.id, conversation: current.conversation } : undefined);
      setFiles([]);
      setNotice('');
      setResults(undefined);
    } catch (error) { fail(error); }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    const form = event.currentTarget;
    const recipientIds = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="recipient"]:checked'), item => item.value);
    if (!selected && !recipientIds.length) { setNotice('Выберите хотя бы одного получателя.'); return; }
    const submission = messageRequest(form, selected ? { replyTo: selected.anchor } : { recipientIds }, pending.current, files);
    if (submission.notice !== undefined) { setNotice(submission.notice); return; }
    pending.current = submission.pending;
    setSending(true);
    setNotice('');
    clearError();
    try {
      await request(submission.path, 'POST', submission.body, submission.pending.key);
      form.reset();
      setFiles([]);
      pending.current = null;
      setNotice('Сообщение отправлено.');
    } catch (error) { fail(error); }
    finally { setSending(false); }
  }

  return <section className="chats"><h2>Чаты</h2>
    {connection !== 'ready' && <Feedback>{offline ? 'Восстанавливаем соединение…' : 'Подключаемся к чату…'}</Feedback>}
    <div className="panel chat-layout">
    <aside className="chat-navigation" aria-label="Диалоги">
    <div className="chat-tools">
      <form role="search" className="actions" onSubmit={event => {
        event.preventDefault();
        const query = String(new FormData(event.currentTarget).get('query') ?? '').trim();
        if (query) { setSearch(query); setResults('search'); setSearchRefresh(value => value + 1); }
      }}>
        <input aria-label="Поиск по сообщениям" type="search" name="query" maxLength={100} required placeholder="Поиск в чатах" />
        <button type="submit">Найти</button>
      </form>
      <button className="secondary" type="button" aria-pressed={results === 'unread'}
        onClick={() => setResults(results === 'unread' ? undefined : 'unread')}>Непрочитанные</button>
    </div>
    {!results && <>
    <div className="chat-choice">
      <label htmlFor="chat-channel">Канал</label>
      <select id="chat-channel" value={channel?.id ?? ''} disabled={sending}
        onChange={event => { setChannelId(Number(event.target.value) || undefined); setFocus(undefined); setFiles([]); setNotice(''); }}>
        <option value="">Лента, личные чаты и группы</option>
        {channels.map(item => <option key={item.id} value={item.id}>{item.name}{item.private ? ' · закрытый' : ''}</option>)}
      </select>
    </div>
    {!channel &&
    <div className="chat-choice">
      <label htmlFor="chat-conversation">Беседа</label>
      <select id="chat-conversation" value={selected?.conversation.key ?? ''} disabled={sending} onChange={event => {
        setFocus(undefined); setSelected(conversations.get(event.target.value)); setFiles([]); setNotice('');
      }}>
        <option value="">Все сообщения</option>
        {[...conversations].map(([key, { conversation }]) => <option key={key} value={key}>{conversationLabel(conversation)}</option>)}
      </select>
    </div>
    }
    <ChannelManagement people={people} request={request} fail={fail} />
    </>}
    </aside>
    <div className="chat-thread">
    {results ? <section aria-label={results === 'unread' ? 'Непрочитанные сообщения' : 'Результаты поиска'}>
      <h3>{results === 'unread' ? 'Непрочитанные сообщения' : 'Результаты поиска'}</h3>
      <div className="actions"><button className="secondary" type="button" onClick={() => setResults(undefined)}>Вернуться в чат</button></div>
      {!offline && !found.length && <Feedback tone={resultPage.busy ? 'info' : 'empty'}>{resultPage.busy ? 'Загрузка…'
        : results === 'unread' ? 'Нет непрочитанных сообщений.' : 'Ничего не найдено.'}</Feedback>}
      <OlderMessages page={resultPage} />
      <ChatMessages messages={found} showConversation open={message => void openMessage(message)}
        mark={results === 'unread' ? message => void markAsRead(message).catch(fail) : undefined} />
    </section> : channel ? <ChannelConversation key={`${channel.id}:${focus?.id ?? ''}`} channel={channel} recent={visible}
      initial={focus?.channel_id === channel.id ? focus : undefined} request={request} fail={fail} clearError={clearError} /> : <>
    <h3 className="thread-title">{selected ? conversationLabel(selected.conversation) : 'Все сообщения'}</h3>
    {selected && focus && <button className="secondary" type="button" onClick={() => setFocus(undefined)}>К новым сообщениям</button>}
    <OlderMessages page={selected ? direct : feed} />
    {!offline && !feed.busy && !direct.busy && !messages.length && <Feedback tone="empty">Доступных сообщений пока нет.</Feedback>}
    <ChatMessages key={`messages:${selected?.conversation.key ?? 'all'}`} messages={messages} showConversation={!selected} focus={focus?.id} follow />
    <form className="composer" key={`composer:${selected?.conversation.key ?? 'all'}`} onSubmit={send}>
      {!selected && <fieldset disabled={sending}>
        <legend>Получатели</legend>
        {available.map(person => <label className="check" key={person.id}>
          <input type="checkbox" name="recipient" value={person.id} />{person.display_name}
        </label>)}
        {!available.length && <p>Нет доступных получателей.</p>}
      </fieldset>}
      <label>Сообщение<textarea name="content" maxLength={4000} disabled={sending} /></label>
      <AttachmentField disabled={sending} files={files} change={items => { setFiles(items); setNotice(''); }} />
      <button disabled={sending || (!selected && !available.length)}>Отправить сообщение</button>
      {notice && <p role="status">{notice}</p>}
    </form></>}
    </div>
    </div>
  </section>;
}

function ChannelConversation({ channel, recent, initial, request, fail, clearError }: {
  channel: Channel; recent: Message[]; initial?: Message; request: Request; fail: (error: unknown) => void; clearError: () => void;
}) {
  const [topics, setTopics] = useState<string[]>();
  const [topic, setTopic] = useState<string | null>(initial?.topic ?? null);
  const [focus, setFocus] = useState(initial?.id);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const pending = useRef<PendingMessage>(null);
  const path = `/channels/${channel.id}`;
  const channelMessages = recent.filter(message => message.channel_id === channel.id);
  const last = channelMessages.at(-1)?.id;
  const page = useMessagePage(topic === null ? undefined : messageUrl(path + '/messages', { topic, around: focus }), request, fail);

  useEffect(() => {
    let active = true;
    void request<string[]>(path + '/topics').then(items => { if (active) setTopics(items); })
      .catch(error => { if (active) fail(error); });
    return () => { active = false; };
  }, [path, last, request, fail]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    const form = event.currentTarget;
    const destination = topic ?? (form.elements.namedItem('topic') as HTMLInputElement).value.trim();
    if (topic === null && !destination) { setNotice('Укажите название темы.'); return; }
    const submission = messageRequest(form, { channelId: channel.id, topic: destination }, pending.current, files);
    if (submission.notice !== undefined) { setNotice(submission.notice); return; }
    pending.current = submission.pending;
    setSending(true);
    setNotice('');
    clearError();
    try {
      await request(submission.path, 'POST', submission.body, submission.pending.key);
      form.reset();
      setFiles([]);
      pending.current = null;
      setTopic(destination);
      setNotice('Сообщение отправлено.');
    } catch (error) { fail(error); }
    finally { setSending(false); }
  }

  const matches = (name: string) => topic !== null && name.toLowerCase() === topic.toLowerCase();
  const listed = topic !== null && !topics?.some(matches) ? [topic, ...(topics ?? [])] : topics ?? [];
  const currentTopic = listed.find(matches);
  const history = topic === null ? [] : merge(page.items, focus ? [] : channelMessages.filter(message => matches(message.topic)));
  return <section aria-label={`Канал ${channel.name}`}>
    <h3 className="thread-title">{channel.name}</h3>
    <div className="chat-choice">
      <label htmlFor="chat-topic">Тема</label>
      <select id="chat-topic" value={currentTopic === undefined ? 'new' : `topic:${currentTopic}`} disabled={sending}
        onChange={event => { setFocus(undefined); setTopic(event.target.value === 'new' ? null : event.target.value.slice(6)); setFiles([]); setNotice(''); }}>
        <option value="new">Новая тема</option>
        {listed.map(name => <option key={name} value={`topic:${name}`}>{name || 'Общий чат'}</option>)}
      </select>
    </div>
    {focus !== undefined && <button className="secondary" type="button" onClick={() => setFocus(undefined)}>К новым сообщениям</button>}
    <OlderMessages page={page} />
    {topic !== null && <ChatMessages key={`messages:${topic}`} messages={history} focus={focus} follow />}
    <form className="composer" key={`composer:${topic ?? 'new'}`} onSubmit={send}>
      {topic === null && <label>Название темы<input name="topic" maxLength={60} disabled={sending} required /></label>}
      <label>Сообщение<textarea name="content" maxLength={4000} disabled={sending} /></label>
      <AttachmentField disabled={sending} files={files} change={items => { setFiles(items); setNotice(''); }} />
      <button disabled={sending}>Отправить сообщение</button>
      {notice && <p role="status">{notice}</p>}
    </form>
  </section>;
}

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChannelManagement } from './channel-management';

type Person = { id: string; display_name: string; chat_ready: boolean; director: boolean };
type Conversation = { key: string; participants: string[] };
type Message = { id: number; sender: string; content: string; topic: string; channel_id: number | null;
  files: number[]; file_names?: string[]; conversation: Conversation | null };
type Channel = { id: number; name: string; private: boolean };
type Request = <T>(path: string, method?: string, data?: unknown, key?: string) => Promise<T>;
type PendingMessage = { payload: string; files: File[]; key: string };
const api = '/api/v1';
const maxAttachments = 5;

function merge(left: Message[], right: Message[]) {
  return [...new Map([...left, ...right].map(message => [message.id, message])).values()]
    .sort((a, b) => a.id - b.id).slice(-100);
}

function conversationLabel({ participants }: Conversation) {
  return `${participants.length > 2 ? 'Группа' : 'Личная беседа'} · ${participants.join(', ')}`;
}

function messageRequest(form: HTMLFormElement, target: object, prior: PendingMessage | null) {
  const files = Array.from((form.elements.namedItem('file') as HTMLInputElement).files ?? []);
  const content = (form.elements.namedItem('content') as HTMLTextAreaElement).value;
  if (!files.length && !content.trim()) return { notice: 'Введите сообщение или прикрепите файл.' };
  if (files.length > maxAttachments) return { notice: 'Приложите не более пяти файлов.' };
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

function AttachmentField({ disabled }: { disabled: boolean }) {
  return <div className="chat-choice">
    <label htmlFor="chat-attachment">Файлы</label>
    <input id="chat-attachment" type="file" name="file" multiple accept=".pdf,.docx,.xlsx,.pptx,.txt,.md"
      disabled={disabled} aria-describedby="chat-file-limits" />
    <small id="chat-file-limits">До 5 файлов по 5 МиБ. PDF, DOCX, XLSX, PPTX, TXT и MD.</small>
  </div>;
}

function ChatMessages({ messages, showConversation = false }: { messages: Message[]; showConversation?: boolean }) {
  return <ul className="entries" aria-label="Сообщения">{messages.map(message => <li key={message.id}>
    <strong>{message.sender}</strong>
    {showConversation && message.conversation && <span className="meta">{conversationLabel(message.conversation)}</span>}
    {message.content.trim() && <p className="content">{message.content}</p>}
    {message.files.map(file => <a key={file} href={`${api}/messages/${message.id}/files/${file}`}>
      Скачать вложение {file}{message.file_names?.[file - 1] ? ` · ${message.file_names[file - 1]}` : ''}
    </a>)}
  </li>)}</ul>;
}

export function Chats({ people, userId, request, fail, clearError }: {
  people: Person[]; userId: string; request: Request; fail: (error: unknown) => void; clearError: () => void;
}) {
  const [recent, setRecent] = useState<Message[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [channelId, setChannelId] = useState<number>();
  const [selected, setSelected] = useState<{ anchor: number; conversation: Conversation }>();
  const [history, setHistory] = useState<Message[]>([]);
  const [ready, setReady] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef<PendingMessage>(null);

  useEffect(() => {
    let active = true;
    let revision = 0;
    const clearChannels = () => {
      revision++;
      setChannels([]);
      setRecent(items => items.filter(message => message.channel_id === null));
    };
    const refresh = () => {
      const version = ++revision;
      return Promise.all([request<Message[]>('/messages'), request<Channel[]>('/channels')]).then(([data, items]) => {
        if (!active || version !== revision) return;
        setChannels(items);
        setRecent(messages => merge(messages, data));
        setReady(true);
        setChannelId(id => items.some(channel => channel.id === id) ? id : undefined);
      }).catch(error => { if (active && version === revision) fail(error); });
    };
    void refresh();
    const events = new EventSource(api + '/events');
    events.addEventListener('open', refresh);
    events.addEventListener('error', clearChannels);
    events.addEventListener('channels-changed', () => { clearChannels(); void refresh(); });
    events.addEventListener('message', event => setRecent(items => merge(items, [JSON.parse(event.data)])));
    return () => { active = false; events.close(); };
  }, [request, fail]);

  useEffect(() => {
    if (!selected) return;
    let active = true;
    void request<Message[]>(`/messages?conversation=${selected.anchor}`).then(data => {
      if (active) setHistory(data);
    }).catch(error => { if (active) fail(error); });
    return () => { active = false; };
  }, [selected, request, fail]);

  const conversations = new Map<string, { anchor: number; conversation: Conversation }>();
  for (const message of [...recent].reverse()) {
    if (message.conversation && !conversations.has(message.conversation.key)) {
      conversations.set(message.conversation.key, { anchor: message.id, conversation: message.conversation });
    }
  }
  if (selected && !conversations.has(selected.conversation.key)) conversations.set(selected.conversation.key, selected);
  const channel = channels.find(item => item.id === channelId);
  const visible = recent.filter(message => message.channel_id === null || channels.some(item => item.id === message.channel_id));
  const messages = selected ? merge(history, visible.filter(message => message.conversation?.key === selected.conversation.key)) : visible;
  const available = people.filter(person => person.chat_ready && person.id !== userId);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    const form = event.currentTarget;
    const recipientIds = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="recipient"]:checked'), item => item.value);
    if (!selected && !recipientIds.length) { setNotice('Выберите хотя бы одного получателя.'); return; }
    const submission = messageRequest(form, selected ? { replyTo: selected.anchor } : { recipientIds }, pending.current);
    if (submission.notice !== undefined) { setNotice(submission.notice); return; }
    pending.current = submission.pending;
    setSending(true);
    setNotice('');
    clearError();
    try {
      await request(submission.path, 'POST', submission.body, submission.pending.key);
      form.reset();
      pending.current = null;
      setNotice('Сообщение отправлено.');
    } catch (error) { fail(error); }
    finally { setSending(false); }
  }

  return <section className="chats"><h2>Чаты</h2>
    <div className="chat-choice">
      <label htmlFor="chat-channel">Канал</label>
      <select id="chat-channel" value={channel?.id ?? ''} disabled={sending}
        onChange={event => { setChannelId(Number(event.target.value) || undefined); setNotice(''); }}>
        <option value="">Лента, личные чаты и группы</option>
        {channels.map(item => <option key={item.id} value={item.id}>{item.name}{item.private ? ' · закрытый' : ''}</option>)}
      </select>
    </div>
    {channel ? <ChannelConversation key={channel.id} channel={channel} recent={visible} request={request} fail={fail} clearError={clearError} /> : <>
    <div className="chat-choice">
      <label htmlFor="chat-conversation">Беседа</label>
      <select id="chat-conversation" value={selected?.conversation.key ?? ''} disabled={sending} onChange={event => {
        setHistory([]); setSelected(conversations.get(event.target.value)); setNotice('');
      }}>
        <option value="">Все сообщения</option>
        {[...conversations].map(([key, { conversation }]) => <option key={key} value={key}>{conversationLabel(conversation)}</option>)}
      </select>
    </div>
    {ready && !messages.length && <p>Доступных сообщений пока нет.</p>}
    <ChatMessages messages={messages} showConversation={!selected} />
    <form className="panel" key={selected?.conversation.key ?? 'all'} onSubmit={send}>
      {!selected && <fieldset disabled={sending}>
        <legend>Получатели</legend>
        {available.map(person => <label className="check" key={person.id}>
          <input type="checkbox" name="recipient" value={person.id} />{person.display_name}
        </label>)}
        {!available.length && <p>Нет доступных получателей.</p>}
      </fieldset>}
      <label>Сообщение<textarea name="content" maxLength={4000} disabled={sending} /></label>
      <AttachmentField disabled={sending} />
      <button disabled={sending || (!selected && !available.length)}>Отправить сообщение</button>
      {notice && <p role="status">{notice}</p>}
    </form></>}
    <ChannelManagement people={people} request={request} fail={fail} />
  </section>;
}

function ChannelConversation({ channel, recent, request, fail, clearError }: {
  channel: Channel; recent: Message[]; request: Request; fail: (error: unknown) => void; clearError: () => void;
}) {
  const [topics, setTopics] = useState<string[]>();
  const [topic, setTopic] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef<PendingMessage>(null);
  const path = `/channels/${channel.id}`;
  const channelMessages = recent.filter(message => message.channel_id === channel.id);
  const last = channelMessages.at(-1)?.id;

  useEffect(() => {
    let active = true;
    void request<string[]>(path + '/topics').then(items => { if (active) setTopics(items); })
      .catch(error => { if (active) fail(error); });
    return () => { active = false; };
  }, [path, last, request, fail]);

  useEffect(() => {
    if (topic === null) return;
    let active = true;
    void request<Message[]>(path + '/messages?' + new URLSearchParams({ topic })).then(data => { if (active) setMessages(data); })
      .catch(error => { if (active) fail(error); });
    return () => { active = false; };
  }, [path, topic, request, fail]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    const form = event.currentTarget;
    const destination = topic ?? (form.elements.namedItem('topic') as HTMLInputElement).value.trim();
    if (topic === null && !destination) { setNotice('Укажите название темы.'); return; }
    const submission = messageRequest(form, { channelId: channel.id, topic: destination }, pending.current);
    if (submission.notice !== undefined) { setNotice(submission.notice); return; }
    pending.current = submission.pending;
    setSending(true);
    setNotice('');
    clearError();
    try {
      await request(submission.path, 'POST', submission.body, submission.pending.key);
      form.reset();
      pending.current = null;
      setTopic(destination);
      setNotice('Сообщение отправлено.');
    } catch (error) { fail(error); }
    finally { setSending(false); }
  }

  const matches = (name: string) => topic !== null && name.toLowerCase() === topic.toLowerCase();
  const listed = topic !== null && !topics?.some(matches) ? [topic, ...(topics ?? [])] : topics ?? [];
  const currentTopic = listed.find(matches);
  const history = topic === null ? [] : merge(messages, channelMessages.filter(message => matches(message.topic)));
  return <section aria-label={`Канал ${channel.name}`}>
    <div className="chat-choice">
      <label htmlFor="chat-topic">Тема</label>
      <select id="chat-topic" value={currentTopic === undefined ? 'new' : `topic:${currentTopic}`} disabled={sending}
        onChange={event => { setMessages([]); setTopic(event.target.value === 'new' ? null : event.target.value.slice(6)); setNotice(''); }}>
        <option value="new">Новая тема</option>
        {listed.map(name => <option key={name} value={`topic:${name}`}>{name || 'Общий чат'}</option>)}
      </select>
    </div>
    {topic !== null && <ChatMessages messages={history} />}
    <form className="panel" key={topic ?? 'new'} onSubmit={send}>
      {topic === null && <label>Название темы<input name="topic" maxLength={60} disabled={sending} required /></label>}
      <label>Сообщение<textarea name="content" maxLength={4000} disabled={sending} /></label>
      <AttachmentField disabled={sending} />
      <button disabled={sending}>Отправить сообщение</button>
      {notice && <p role="status">{notice}</p>}
    </form>
  </section>;
}

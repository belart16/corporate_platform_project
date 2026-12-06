import { useEffect, useRef, useState, type FormEvent } from 'react';

type Person = { id: string; display_name: string; chat_ready: boolean };
type Conversation = { key: string; participants: string[] };
type Message = { id: number; sender: string; content: string; files: number[]; conversation: Conversation | null };
type Request = <T>(path: string, method?: string, data?: unknown, key?: string) => Promise<T>;
const api = '/api/v1';

function merge(left: Message[], right: Message[]) {
  return [...new Map([...left, ...right].map(message => [message.id, message])).values()]
    .sort((a, b) => a.id - b.id).slice(-100);
}

function conversationLabel({ participants }: Conversation) {
  return `${participants.length > 2 ? 'Группа' : 'Личная беседа'} · ${participants.join(', ')}`;
}

export function Chats({ people, request, fail, clearError }: {
  people: Person[]; request: Request; fail: (error: unknown) => void; clearError: () => void;
}) {
  const [recent, setRecent] = useState<Message[]>([]);
  const [selected, setSelected] = useState<{ anchor: number; conversation: Conversation }>();
  const [history, setHistory] = useState<Message[]>([]);
  const [ready, setReady] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState('');
  const pending = useRef<{ payload: string; key: string }>(null);

  useEffect(() => {
    let active = true;
    const refresh = () => request<Message[]>('/messages').then(data => {
      if (active) { setRecent(items => merge(items, data)); setReady(true); }
    }).catch(error => { if (active) fail(error); });
    void refresh();
    const events = new EventSource(api + '/events');
    events.addEventListener('cursor', refresh);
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
  const messages = selected ? merge(history, recent.filter(message => message.conversation?.key === selected.conversation.key)) : recent;
  const available = people.filter(person => person.chat_ready);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const recipientIds = data.getAll('recipient');
    if (!selected && !recipientIds.length) { setNotice('Выберите хотя бы одного получателя.'); return; }
    const payload = { ...(selected ? { replyTo: selected.anchor } : { recipientIds }), content: data.get('content') };
    const serialized = JSON.stringify(payload);
    if (pending.current?.payload !== serialized) pending.current = { payload: serialized, key: crypto.randomUUID() };
    setSending(true);
    setNotice('');
    clearError();
    try {
      await request('/messages', 'POST', payload, pending.current.key);
      form.reset();
      pending.current = null;
      setNotice('Сообщение отправлено.');
    } catch (error) { fail(error); }
    finally { setSending(false); }
  }

  return <section className="chats"><h2>Чаты</h2>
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
    <ul className="entries" aria-label="Сообщения">{messages.map(message => <li key={message.id}>
      <strong>{message.sender}</strong>
      {!selected && message.conversation && <span className="meta">{conversationLabel(message.conversation)}</span>}
      <p className="content">{message.content}</p>
      {message.files.map(file => <a key={file} href={`${api}/messages/${message.id}/files/${file}`}>Скачать вложение {file}</a>)}
    </li>)}</ul>
    <form className="panel" key={selected?.conversation.key ?? 'all'} onSubmit={send}>
      {!selected && <fieldset disabled={sending}>
        <legend>Получатели</legend>
        {available.map(person => <label className="check" key={person.id}>
          <input type="checkbox" name="recipient" value={person.id} />{person.display_name}
        </label>)}
        {!available.length && <p>Нет доступных получателей.</p>}
      </fieldset>}
      <label>Сообщение<textarea name="content" maxLength={4000} disabled={sending} required /></label>
      <button disabled={sending || (!selected && !available.length)}>Отправить сообщение</button>
      {notice && <p role="status">{notice}</p>}
    </form>
  </section>;
}

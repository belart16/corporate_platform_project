import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Staff } from './staff';
import { Permissions } from './permissions';
import { Chats } from './chats';
import { Avatar, Badge, BrandMark, Dialog, Feedback, Icon } from './ui';
import './style.css';

type Person = { id: string; display_name: string };
type ChatPerson = Person & { chat_ready: boolean; director: boolean };
type Profile = Person & { email: string; session_expires_at: string; can_manage_staff: boolean; can_manage_permissions: boolean };
type Mail = { id: string; mailbox: string; subject: string };
type Materials = Omit<Mail, 'id'> & { body: string; files: { id: number; filename: string }[] };
type Article = Materials & { id: string; canAssign: boolean; canReply: boolean };
type Task = { id: string; assignee_id: string; source_id: string | null; instruction: string; due_at: string; result: string | null };
type Notice = { task_id: string };
const modules = ['Чаты', 'Входящая почта', 'Поручения', 'Сотрудники', 'Права доступа'] as const;
const moduleIcons = { 'Чаты': 'chat', 'Входящая почта': 'mail', 'Поручения': 'tasks',
  'Сотрудники': 'people', 'Права доступа': 'shield' } as const;
type Section = typeof modules[number] | 'Профиль';

const api = '/api/v1';

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function request<T>(path: string, method = 'GET', data?: unknown, key?: string): Promise<T> {
  const headers: Record<string, string> = {};
  const multipart = data instanceof FormData;
  if (data !== undefined && !multipart) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const response = await fetch(api + path, { method, headers, body: multipart ? data : JSON.stringify(data) });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const message = response.status === 413 && path === '/messages/with-file' ? 'Вложения превышают лимит 100 МиБ'
      : response.status === 404 ? 'Объект недоступен' : body?.message || 'Запрос не выполнен';
    throw new RequestError(response.status, message);
  }
  return response.json();
}

function App() {
  const [session, setSession] = useState<{ user?: Profile | null; message?: string }>({});
  const [signingIn, setSigningIn] = useState(false);
  const sessionChanges = useRef<BroadcastChannel>(null);

  useEffect(() => {
    const channel = new BroadcastChannel('platform:session');
    sessionChanges.current = channel;
    channel.onmessage = () => {
      setSession({});
      location.reload();
    };
    request<Profile>('/me').then(user => setSession({ user })).catch((error: unknown) => {
      if (error instanceof RequestError && error.status === 401) {
        setSession({ user: null });
        return;
      }
      setSession({ user: null, message: error instanceof Error ? error.message : 'Не удалось проверить сессию' });
    });
    return () => {
      sessionChanges.current = null;
      channel.close();
    };
  }, []);

  async function logIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setSigningIn(true);
    setSession({ user: null });
    try {
      const user = await request<Profile>('/auth/login', 'POST', Object.fromEntries(values));
      setSession({ user });
      sessionChanges.current?.postMessage(null);
    } catch (error) {
      setSession({ user: null, message: error instanceof Error ? error.message : 'Не удалось войти' });
    } finally {
      setSigningIn(false);
    }
  }

  const { user, message } = session;
  if (user === undefined) return <main className="login shell"><Feedback>Загрузка…</Feedback></main>;
  if (!user) return <main className="login shell">
    <div className="brand"><BrandMark /><h1>Корпоративная платформа</h1></div>
    {message && <Feedback tone="error">{message}</Feedback>}
    <form className="panel" onSubmit={logIn}>
      <label>Тестовая почта<input type="email" name="email" autoComplete="username" required /></label>
      <label>Пароль<input type="password" name="password" autoComplete="current-password" required /></label>
      <button disabled={signingIn}>{signingIn ? 'Вход…' : 'Войти'}</button>
    </form>
  </main>;

  function endSession(message?: string) {
    setSession(current => current.user === user ? { user: null, message } : current);
    if (message === undefined) sessionChanges.current?.postMessage(null);
  }

  return <Workspace user={user} endSession={endSession} />;
}

function Workspace({ user, endSession }: { user: Profile; endSession: (message?: string) => void }) {
  const [error, setError] = useState('');
  const [signingOut, setSigningOut] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [section, setSection] = useState<Section>('Чаты');
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [canManagePermissions, setCanManagePermissions] = useState(user.can_manage_permissions);
  const [articleId, setArticleId] = useState(() => new URLSearchParams(location.search).get('article'));
  const [taskId, setTaskId] = useState(() => new URLSearchParams(location.search).get('task'));

  const fail = useCallback((error: unknown) => {
    if (error instanceof RequestError && error.status === 401) {
      endSession('Сессия завершилась. Войдите снова.');
      return;
    }
    setError(error instanceof Error ? error.message : 'Запрос не выполнен');
  }, [endSession]);

  useEffect(() => {
    request<ChatPerson[]>('/people').then(setPeople).catch(fail);
    const refresh = () => {
      void request<Notice[]>('/notifications').then(setNotices).catch(fail);
      void request<Profile>('/me').then(profile => setCanManagePermissions(profile.can_manage_permissions)).catch(fail);
    };
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [user]);

  useEffect(() => {
    if (!menuOpen) return;
    const desktop = matchMedia('(min-width: 48rem)');
    const closeOnDesktop = () => { if (desktop.matches) setMenuOpen(false); };
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, [menuOpen]);

  async function logOut() {
    setSigningOut(true);
    try {
      await request('/auth/logout', 'POST');
      endSession();
    } catch (error) {
      setSigningOut(false);
      fail(error);
    }
  }

  function open(section: Section, id?: string) {
    setMenuOpen(false);
    setError('');
    setSection(section);
    setArticleId(section === 'Входящая почта' ? id ?? null : null);
    setTaskId(section === 'Поручения' ? id ?? null : null);
    const query = id ? '?' + new URLSearchParams({ [section === 'Поручения' ? 'task' : 'article']: id }) : '/';
    history.replaceState(null, '', query);
  }

  const availableSection = section === 'Права доступа' && !canManagePermissions ? 'Чаты' : section;
  const activeSection = taskId ? 'Поручения' : articleId ? 'Входящая почта' : availableSection;
  const recipients = people.filter(person => person.id !== user.id);
  const navigation = <nav className="navigation" aria-label="Разделы">
      {modules.filter(label => (label !== 'Сотрудники' || user.can_manage_staff) &&
        (label !== 'Права доступа' || canManagePermissions)).map(label =>
        <button className="nav-link" type="button" key={label} aria-current={label === activeSection ? 'page' : undefined}
          onClick={() => open(label)}><Icon name={moduleIcons[label]} /><span>{label}</span></button>)}
      {notices.length > 0 && <button className="nav-link nav-notice" type="button" aria-label="Открыть последнее уведомление"
        aria-description={`Доступно уведомлений: ${notices.length}`}
        onClick={() => open('Поручения', notices[0].task_id)}>
        <Icon name="bell" /><span>Уведомления</span><Badge tone="info">{notices.length}</Badge>
      </button>}
    </nav>;
  const account = <div className="account">
    <button type="button" className="account-profile" aria-label="Профиль"
      aria-current={activeSection === 'Профиль' ? 'page' : undefined} onClick={() => open('Профиль')}>
      <Avatar name={user.display_name} /><span><strong>{user.display_name}</strong><small>Профиль</small></span>
    </button>
    <button type="button" className="secondary icon-button" aria-label={signingOut ? 'Выход…' : 'Выйти'}
      title="Выйти" disabled={signingOut} onClick={logOut}><Icon name="exit" /></button>
  </div>;
  return <div className="workspace">
    <a className="skip-link" href="#main">К содержанию</a>
    <aside className="sidebar">
      <div className="brand"><BrandMark /><h1>Корпоративная платформа</h1></div>
      {navigation}
      {account}
    </aside>
    <header className="mobile-header">
      <button className="secondary icon-button" type="button" aria-label="Открыть меню" aria-haspopup="dialog"
        aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><Icon name="menu" /></button>
      <BrandMark />
      {account}
    </header>
    {menuOpen && <Dialog title="Разделы платформы" close={() => setMenuOpen(false)} drawer>{navigation}</Dialog>}
    <main className="workspace-main" id="main" tabIndex={-1}>
    {error && <Feedback tone="error">{error}</Feedback>}
    {activeSection === 'Сотрудники' && user.can_manage_staff &&
      <Staff request={request} fail={fail} clearError={() => setError('')} />}
    {activeSection === 'Права доступа' && canManagePermissions && <Permissions request={request} fail={fail} />}
    {activeSection === 'Профиль' && <section className="profile" aria-labelledby="profile-title">
      <h2 id="profile-title">Профиль</h2>
      <dl className="profile-details panel">
        <div><dt>Имя</dt><dd>{user.display_name}</dd></div>
        <div><dt>Учётная запись</dt><dd>{user.email}</dd></div>
        <div><dt>Сессия действует до</dt><dd><time dateTime={user.session_expires_at}>
          {new Date(user.session_expires_at).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })}
        </time></dd></div>
      </dl>
    </section>}
    {activeSection === 'Чаты' && <Chats people={people} userId={user.id} request={request} fail={fail} clearError={() => setError('')} />}
    {activeSection === 'Входящая почта' && <Inbox id={articleId} people={recipients}
      openArticle={id => open('Входящая почта', id)} openTask={id => open('Поручения', id)} fail={fail} />}
    {activeSection === 'Поручения' && <Tasks id={taskId} user={user} openTask={id => open('Поручения', id)}
      notices={notices} fail={fail} />}
    </main>
  </div>;
}

function Recipient({ people }: { people: Person[] }) {
  return <select name="recipient" defaultValue="" required>
    <option value="" disabled>Выберите сотрудника</option>
    {people.map(person => <option value={person.id} key={person.id}>{person.display_name}</option>)}
  </select>;
}

function Inbox({ id, people, openArticle, openTask, fail }: {
  id: string | null; people: Person[]; openArticle: (id: string) => void;
  openTask: (id: string) => void; fail: (error: unknown) => void;
}) {
  const [mail, setMail] = useState<Mail[]>([]);
  const [loading, setLoading] = useState(true);
  const [article, setArticle] = useState<Article>();
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState('');
  const [intent, setIntent] = useState<{ data: string; key: string }>();

  useEffect(() => {
    let active = true;
    setLoading(true);
    setArticle(undefined);
    setStatus('');
    const pending = id ? request<Article>('/mail/articles/' + id).then(value => { if (active) setArticle(value); })
      : request<Mail[]>('/mail/articles').then(value => { if (active) setMail(value); });
    void pending.catch(error => { if (active) fail(error); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id]);

  async function submit(event: FormEvent<HTMLFormElement>, reply: boolean) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const payload = reply ? { sourceId: id, body: data.get('body'), confirmed: data.has('confirmed') }
      : { sourceId: id, assigneeId: data.get('recipient'), instruction: data.get('instruction'),
        dueAt: new Date(String(data.get('dueAt'))).toISOString(), attachmentIds: data.getAll('files').map(Number) };
    const serialized = JSON.stringify(payload);
    const pending = intent?.data === serialized ? intent : { data: serialized, key: crypto.randomUUID() };
    setIntent(pending);
    setSending(true);
    try {
      const result = await request<{ id: string; status: string }>(reply ? '/mail/replies' : '/tasks', 'POST', payload, pending.key);
      if (reply) setStatus(result.status === 'accepted' ? 'Zammad принял ответ.' : 'Требуется проверить доставку.');
      else openTask(result.id);
    } catch (error) { fail(error); }
    finally { setSending(false); }
  }

  let detail: ReactNode;
  if (article?.id === id && article) {
    detail = <article className="panel">
      <h3>{article.subject}</h3>
      <p className="meta">{article.mailbox}</p>
      <p className="content">{article.body}</p>
      <ul>{article.files.map(file => <li key={file.id}>
        <a href={`${api}/mail/articles/${id}/files/${file.id}`} download={file.filename}>{file.filename}</a>
      </li>)}</ul>
      {article.canAssign && <form onSubmit={event => submit(event, false)}>
          <h3>Назначить поручение</h3>
          <label>Исполнитель<Recipient people={people} /></label>
          <label>Инструкция<textarea name="instruction" maxLength={4000} required /></label>
          <label>Срок<input type="datetime-local" name="dueAt" required /></label>
          {article.files.length > 0 && <fieldset><legend>Материалы для исполнителя</legend>
            {article.files.map(file => <label className="check" key={file.id}>
              <input type="checkbox" name="files" value={file.id} />{file.filename}
            </label>)}
          </fieldset>}
          <button disabled={sending}>Назначить поручение</button>
        </form>}
      {article.canReply && <form onSubmit={event => submit(event, true)}>
          <h3>Ответ на тестовое письмо</h3>
          <label>Текст ответа<textarea name="body" maxLength={4000} required /></label>
          <label className="check"><input type="checkbox" name="confirmed" required />Подтверждаю отправку в тестовый ящик</label>
          <button disabled={sending}>Отправить ответ</button>
          {status && <Feedback>{status}</Feedback>}
        </form>}
    </article>;
  }
  return <section><h2>Входящая почта</h2>
    {loading ? <Feedback>Загрузка писем…</Feedback> : id ? detail :
      !mail.length ? <Feedback tone="empty">Нет доступных писем.</Feedback> : <ul className="entries work-list">
      {mail.map(item => <li key={item.id}><button className="entry" onClick={() => openArticle(item.id)}>
        <strong>{item.subject}</strong><span className="meta">{item.mailbox}</span>
      </button></li>)}
    </ul>}
  </section>;
}

function Tasks({ id, user, openTask, notices, fail }: {
  id: string | null; user: Person; openTask: (id: string) => void;
  notices: Notice[]; fail: (error: unknown) => void;
}) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [task, setTask] = useState<Task>();
  const [showMaterials, setShowMaterials] = useState(false);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setTask(undefined);
    setShowMaterials(false);
    const pending = id ? request<Task>('/tasks/' + id).then(value => { if (active) setTask(value); })
      : request<Task[]>('/tasks').then(value => { if (active) setTasks(value); });
    void pending.catch(error => { if (active) fail(error); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id]);

  async function result(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const value = new FormData(event.currentTarget).get('result');
      await request('/tasks/' + id + '/result', 'POST', { result: value });
      setTask(await request<Task>('/tasks/' + id));
    } catch (error) { fail(error); }
  }
  const sourceId = task?.source_id;
  return <section><h2>Поручения</h2>
    {loading && <Feedback>Загрузка поручений…</Feedback>}
    {!id && !loading && (tasks.length ? <ul className="entries work-list">{tasks.map(item => <li key={item.id}>
      <button className="entry" onClick={() => openTask(item.id)}>{item.instruction}
        {notices.some(notice => notice.task_id === item.id) && <Badge tone="info">Вам назначено</Badge>}
      </button></li>)}</ul> : <Feedback tone="empty">Нет доступных поручений.</Feedback>)}
    {task?.id === id && task && <article className="panel">
      <h3>{task.instruction}</h3>
      <p>Срок до {new Date(task.due_at).toLocaleString('ru-RU')}</p>
      {sourceId && <>
        <button type="button" className="secondary" aria-expanded={showMaterials} onClick={() => setShowMaterials(value => !value)}>
          {showMaterials ? 'Скрыть материалы письма' : 'Открыть материалы письма'}
        </button>
        {showMaterials && <TaskMaterials key={task.id} id={task.id} fail={fail} />}
      </>}
      {task.result ? <><h3>Результат</h3><p className="content">{task.result}</p></>
        : task.assignee_id === user.id && <form onSubmit={result}>
          <label>Результат<textarea name="result" maxLength={4000} required /></label>
          <button>Представить результат</button>
        </form>}
    </article>}
  </section>;
}

function TaskMaterials({ id, fail }: { id: string; fail: (error: unknown) => void }) {
  const [materials, setMaterials] = useState<Materials | null>();
  const path = `/tasks/${id}/materials`;
  useEffect(() => {
    let active = true;
    request<Materials>(path).then(value => { if (active) setMaterials(value); }).catch(error => {
      if (active) { setMaterials(null); fail(error); }
    });
    return () => { active = false; };
  }, [path, fail]);

  if (materials === undefined) return <Feedback>Загрузка материалов…</Feedback>;
  if (!materials) return null;
  return <section className="panel" aria-label="Материалы поручения">
    <h4>{materials.subject}</h4>
    <p className="meta">{materials.mailbox}</p>
    <p className="content">{materials.body}</p>
    {materials.files.length ? <ul aria-label="Вложения поручения">{materials.files.map(file => <li key={file.id}>
      <a href={`${api}${path}/files/${file.id}`} download={file.filename}>{file.filename}</a>
    </li>)}</ul> : <p>В этом поручении нет доступных вложений.</p>}
  </section>;
}

createRoot(document.getElementById('root')!).render(<App />);

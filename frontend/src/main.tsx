import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Staff } from './staff';
import { Permissions } from './permissions';
import { Chats } from './chats';
import { Inbox, Tasks } from './work-items';
import { Avatar, Badge, BrandMark, Dialog, Feedback, Icon } from './ui';
import './style.css';

type Person = { id: string; display_name: string };
type ChatPerson = Person & { chat_ready: boolean; director: boolean };
type Profile = Person & { email: string; session_expires_at: string; can_manage_staff: boolean; can_manage_permissions: boolean };
type Notice = { task_id: string };
const modules = ['Чаты', 'Входящая почта', 'Поручения', 'Сотрудники'] as const;
const moduleIcons = { 'Чаты': 'chat', 'Входящая почта': 'mail', 'Поручения': 'tasks',
  'Сотрудники': 'people' } as const;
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
  const [compact, setCompact] = useState(false);
  const [section, setSection] = useState<Section>('Чаты');
  const [directoryTab, setDirectoryTab] = useState(user.can_manage_staff ? 'staff' : 'permissions');
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [canManagePermissions, setCanManagePermissions] = useState(user.can_manage_permissions);
  const [articleId, setArticleId] = useState(() => new URLSearchParams(location.search).get('article'));
  const [taskId, setTaskId] = useState(() => new URLSearchParams(location.search).get('task'));
  const directoryAvailable = user.can_manage_staff || canManagePermissions;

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

  useEffect(() => {
    if (!directoryAvailable && section === 'Сотрудники') setSection('Чаты');
    if (!canManagePermissions && user.can_manage_staff) setDirectoryTab('staff');
  }, [directoryAvailable, canManagePermissions, section, user.can_manage_staff]);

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

  const availableSection = section === 'Сотрудники' && !directoryAvailable ? 'Чаты' : section;
  const activeSection = taskId ? 'Поручения' : articleId ? 'Входящая почта' : availableSection;
  const split = activeSection === 'Чаты' || activeSection === 'Входящая почта';
  const showRights = canManagePermissions && (!user.can_manage_staff || directoryTab === 'permissions');
  const recipients = people.filter(person => person.id !== user.id);
  const navigation = <nav className="navigation" aria-label="Разделы">
      {modules.filter(label => label !== 'Сотрудники' || directoryAvailable).map(label =>
        <button className="nav-link" type="button" key={label} aria-current={label === activeSection ? 'page' : undefined}
          aria-label={label} title={label}
          onClick={() => open(label)}><Icon name={moduleIcons[label]} /><span>{label}</span></button>)}
      {notices.length > 0 && <button className="nav-link nav-notice" type="button" aria-label="Открыть последнее уведомление"
        title="Открыть последнее уведомление"
        aria-description={`Доступно уведомлений: ${notices.length}`}
        onClick={() => open('Поручения', notices[0].task_id)}>
        <Icon name="bell" /><span>Уведомления</span><Badge tone="info">{notices.length}</Badge>
      </button>}
    </nav>;
  const account = <div className="account">
    <button type="button" className="account-profile" aria-label="Профиль" title={user.display_name}
      aria-current={activeSection === 'Профиль' ? 'page' : undefined} onClick={() => open('Профиль')}>
      <Avatar name={user.display_name} /><span className="account-name"><strong>{user.display_name}</strong><small>Профиль</small></span>
    </button>
    <button type="button" className="secondary icon-button" aria-label={signingOut ? 'Выход…' : 'Выйти'}
      title="Выйти" disabled={signingOut} onClick={logOut}><Icon name="exit" /></button>
  </div>;
  return <div className={`workspace${compact ? ' workspace--compact' : ''}`}>
    <a className="skip-link" href="#main">К содержанию</a>
    <aside className="sidebar">
      <div className="brand"><BrandMark /><h1>Корпоративная платформа</h1></div>
      {navigation}
      <div className="sidebar-foot">
        <button className="nav-link sidebar-toggle" type="button" title={compact ? 'Развернуть меню' : 'Свернуть меню'}
          aria-label={compact ? 'Развернуть меню' : 'Свернуть меню'} aria-expanded={!compact}
          onClick={() => setCompact(value => !value)}>
          <Icon name="back" /><span>{compact ? 'Развернуть меню' : 'Свернуть меню'}</span>
        </button>
        {account}
      </div>
    </aside>
    <header className="mobile-header">
      <button className="secondary icon-button" type="button" aria-label="Открыть меню" aria-haspopup="dialog"
        aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><Icon name="menu" /></button>
      <BrandMark />
      {account}
    </header>
    {menuOpen && <Dialog title="Разделы платформы" close={() => setMenuOpen(false)} drawer>{navigation}</Dialog>}
    <main className={`workspace-main${split ? ' workspace-main--split' : ''}`} id="main" tabIndex={-1}>
    {error && <Feedback tone="error">{error}</Feedback>}
    {activeSection === 'Сотрудники' && directoryAvailable && <>
      {user.can_manage_staff && canManagePermissions && <div className="directory-tabs" role="group" aria-label="Управление сотрудниками">
        <button type="button" className="secondary" aria-pressed={!showRights} onClick={() => setDirectoryTab('staff')}>Справочники</button>
        <button type="button" className="secondary" aria-pressed={showRights} onClick={() => setDirectoryTab('permissions')}>Права доступа</button>
      </div>}
      {showRights ? <Permissions request={request} fail={fail} /> :
        <Staff request={request} fail={fail} clearError={() => setError('')} />}
    </>}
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
      openArticle={id => open('Входящая почта', id)} openTask={id => open('Поручения', id)} fail={fail} request={request} />}
    {activeSection === 'Поручения' && <Tasks id={taskId} user={user} openTask={id => open('Поручения', id)}
      notices={notices} fail={fail} request={request} people={people} />}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);

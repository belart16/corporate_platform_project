import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Staff } from './staff';
import { StaffDirectory, type DirectoryPerson } from './staff-directory';
import { Chats } from './chats';
import { Inbox, Tasks } from './work-items';
import { Avatar, BrandMark, Dialog, Feedback, Icon } from './ui';
import './style.css';

type Person = { id: string; display_name: string };
type Profile = Person & { email: string; session_expires_at: string; can_manage_staff: boolean; can_manage_permissions: boolean; can_create_tasks?: boolean };
type Notice = { task_id: string; summary: string; created_at: string };
const noticeDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const modules = ['Чаты', 'Входящая почта', 'Поручения', 'Сотрудники'] as const;
const moduleIcons = { 'Чаты': 'chat', 'Входящая почта': 'mail', 'Поручения': 'tasks',
  'Сотрудники': 'people' } as const;
type Section = typeof modules[number] | 'Профиль' | 'Настройки';
const settingsTabs = { personal: 'Личные', people: 'Учётные записи', departments: 'Подразделения' } as const;
type SettingsTab = keyof typeof settingsTabs;

const api = '/api/v1';
const narrowNavigation = '(width <= 60rem)';
const navigationPreference = 'platform:navigation';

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
  const [isMobile, setIsMobile] = useState(() => matchMedia(narrowNavigation).matches);
  const [expanded, setExpanded] = useState(() => {
    try { return localStorage.getItem(navigationPreference) === 'expanded'; }
    catch { return false; }
  });
  const [previewDismissed, setPreviewDismissed] = useState(false);
  const [section, setSection] = useState<Section>('Чаты');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('personal');
  const [people, setPeople] = useState<DirectoryPerson[]>();
  const [directRecipient, setDirectRecipient] = useState<Person>();
  const [notices, setNotices] = useState<Notice[]>([]);
  const [profile, setProfile] = useState(user);
  const [articleId, setArticleId] = useState(() => new URLSearchParams(location.search).get('article'));
  const [taskId, setTaskId] = useState(() => new URLSearchParams(location.search).get('task'));
  const sidebar = useRef<HTMLElement>(null);
  const accountPanel = useRef<HTMLDivElement>(null);
  const noticePanel = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);

  const fail = useCallback((error: unknown) => {
    if (error instanceof RequestError && error.status === 401) {
      endSession('Сессия завершилась. Войдите снова.');
      return;
    }
    setError(error instanceof Error ? error.message : 'Запрос не выполнен');
  }, [endSession]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const report = (error: unknown) => { if (active) fail(error); };
    async function refresh() {
      await Promise.all([
        request<DirectoryPerson[]>('/people').then(value => { if (active) setPeople(value); }).catch(report),
        request<Notice[]>('/notifications').then(value => { if (active) setNotices(value); }).catch(report),
        request<Profile>('/me').then(value => { if (active) setProfile(value); }).catch(report)
      ]);
      if (active) timer = setTimeout(refresh, 3000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [fail]);

  useEffect(() => {
    const mobile = matchMedia(narrowNavigation);
    function resize() {
      setIsMobile(mobile.matches);
      setMenuOpen(false);
      setPreviewDismissed(false);
    }
    mobile.addEventListener('change', resize);
    return () => mobile.removeEventListener('change', resize);
  }, []);

  useEffect(() => {
    if (expanded || isMobile) return;
    function dismissPreview(event: KeyboardEvent) {
      if (event.key === 'Escape' && sidebar.current?.matches(':hover, :focus-within') &&
        !document.querySelector(':popover-open, dialog[open]')) setPreviewDismissed(true);
    }
    document.addEventListener('keydown', dismissPreview);
    return () => document.removeEventListener('keydown', dismissPreview);
  }, [expanded, isMobile]);

  const sectionAvailable = section !== 'Сотрудники' || !profile.can_manage_staff;
  useEffect(() => {
    if (sectionAvailable) return;
    setSection('Чаты');
    setError('');
    main.current?.focus();
  }, [sectionAvailable]);

  function changeNavigation(next: boolean) {
    setPreviewDismissed(false);
    setExpanded(next);
    try { localStorage.setItem(navigationPreference, next ? 'expanded' : 'compact'); }
    catch { /* The preference still applies to the open workspace. */ }
  }

  function toggleMenu() {
    if (isMobile) {
      setMenuOpen(true);
      return;
    }
    changeNavigation(!expanded);
  }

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
    if (!expanded && !isMobile && sidebar.current?.matches(':hover, :focus-within')) setPreviewDismissed(true);
    setError('');
    setSection(section);
    setDirectRecipient(undefined);
    setArticleId(section === 'Входящая почта' ? id ?? null : null);
    setTaskId(section === 'Поручения' ? id ?? null : null);
    const query = id ? '?' + new URLSearchParams({ [section === 'Поручения' ? 'task' : 'article']: id }) : '/';
    history.replaceState(null, '', query);
  }

  const availableSection = sectionAvailable ? section : 'Чаты';
  const activeSection = taskId ? 'Поручения' : articleId ? 'Входящая почта' : availableSection;
  const activeSettingsTab = profile.can_manage_staff ? settingsTab : 'personal';
  const split = activeSection === 'Чаты' || activeSection === 'Входящая почта' || activeSection === 'Поручения';
  const recipients = (people ?? []).filter(person => person.id !== user.id);
  const menuLabel = isMobile ? 'Открыть меню' : expanded ? 'Свернуть меню' : 'Развернуть меню';
  const navigation = <nav className="navigation" aria-label="Разделы" id="workspace-navigation">
    {modules.filter(module => module !== 'Сотрудники' || !profile.can_manage_staff).map(module => {
      const label = module === 'Входящая почта' ? 'Почта' : module;
      return <button className="nav-link" type="button" key={module} aria-current={module === activeSection ? 'page' : undefined}
        aria-label={label} onClick={() => open(module)}><Icon name={moduleIcons[module]} /><span>{label}</span></button>;
    })}
  </nav>;

  function openAccountSection(section: 'Профиль' | 'Настройки') {
    accountPanel.current?.hidePopover();
    open(section);
    main.current?.focus({ preventScroll: true });
  }

  return <div className={`workspace${expanded ? ' workspace--expanded' : ''}`}>
    <a className="skip-link" href="#main">К содержанию</a>
    <header className="topbar">
      <button className="icon-button" type="button" aria-label={menuLabel} title={menuLabel}
        aria-expanded={isMobile ? menuOpen : expanded} aria-haspopup={isMobile ? 'dialog' : undefined}
        aria-controls={isMobile ? menuOpen ? 'mobile-navigation' : undefined : 'workspace-navigation'}
        onClick={toggleMenu}><Icon name="menu" /></button>
      <span className="workspace-name">Рабочее пространство</span>
      <div className="topbar-actions">
        <button className="icon-button notice-button" type="button" popoverTarget="notice-panel"
          aria-label="Уведомления" title="Уведомления" aria-description={`Доступно уведомлений: ${notices.length}`}>
          <Icon name="bell" />{notices.length > 0 && <span className="topbar-count" aria-hidden="true">{notices.length}</span>}
        </button>
        <button className="icon-button" type="button" popoverTarget="account-panel"
          aria-label="Меню профиля" title="Меню профиля"><Avatar name={profile.display_name} /></button>
      </div>
      <section id="notice-panel" ref={noticePanel} className="account-panel notice-panel" popover="auto" aria-labelledby="notice-title">
        <h2 id="notice-title">Уведомления</h2>
        {notices.length ? <ul className="pane-scroll" aria-label="Список уведомлений">
          {notices.map(notice => <li key={notice.task_id}>
            <button type="button" data-task-id={notice.task_id} onClick={() => {
              noticePanel.current?.hidePopover();
              open('Поручения', notice.task_id);
              main.current?.focus({ preventScroll: true });
            }}>
              <span className="notice-summary">{notice.summary || 'Назначено поручение'}</span>
              <time className="meta" dateTime={notice.created_at}>{noticeDate.format(new Date(notice.created_at))}</time>
            </button>
          </li>)}
        </ul> : <p className="meta">Уведомлений пока нет.</p>}
      </section>
      <div className="account-panel" id="account-panel" ref={accountPanel} popover="auto"
        role="group" aria-label="Учётная запись">
        <div className="account-summary"><Avatar name={profile.display_name} /><strong>{profile.display_name}</strong></div>
        <div className="account-links">
          <button type="button" className="nav-link" onClick={() => openAccountSection('Профиль')}>
            <Icon name="person" />Мой профиль
          </button>
          <button type="button" className="nav-link" onClick={() => openAccountSection('Настройки')}>
            <Icon name="settings" />Настройки
          </button>
          <button type="button" className="nav-link" disabled={signingOut} onClick={logOut}>
            <Icon name="exit" />{signingOut ? 'Выход…' : 'Выйти'}
          </button>
        </div>
      </div>
    </header>
    {!isMobile && <aside className={`sidebar${previewDismissed ? ' sidebar--preview-dismissed' : ''}`} ref={sidebar}
      onPointerLeave={() => setPreviewDismissed(false)} onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPreviewDismissed(false);
      }}>{navigation}</aside>}
    {isMobile && menuOpen && <Dialog id="mobile-navigation" title="Разделы платформы"
      close={() => setMenuOpen(false)} drawer>{navigation}</Dialog>}
    <main className={`workspace-main${split ? ' workspace-main--split' : ''}`} id="main" tabIndex={-1} ref={main}>
    {error && <Feedback tone="error">{error}</Feedback>}
    {activeSection === 'Сотрудники' && <StaffDirectory people={people} userId={user.id}
      canManagePermissions={profile.can_manage_permissions} request={request} fail={fail}
      openChat={({ id, display_name }) => {
        open('Чаты');
        setDirectRecipient({ id, display_name });
      }} />}
    {activeSection === 'Настройки' && <section aria-labelledby="settings-title">
      <h2 id="settings-title">Настройки</h2>
      {profile.can_manage_staff && <div className="workspace-filters settings-tabs" role="group" aria-label="Разделы настроек">
        {(Object.keys(settingsTabs) as SettingsTab[]).map(tab => <button key={tab} type="button"
          className="secondary" aria-pressed={tab === activeSettingsTab} onClick={() => {
            setSettingsTab(tab);
            setError('');
          }}>{settingsTabs[tab]}</button>)}
      </div>}
      {activeSettingsTab === 'personal' ? <div className="profile panel">
        <label className="check"><input type="checkbox" checked={expanded}
          onChange={event => changeNavigation(event.currentTarget.checked)} />Закрепить меню на широком экране</label>
      </div> : <Staff key={activeSettingsTab} view={activeSettingsTab} request={request} fail={fail} clearError={() => setError('')} />}
    </section>}
    {activeSection === 'Профиль' && <section className="profile" aria-labelledby="profile-title">
      <h2 id="profile-title">Профиль</h2>
      <dl className="profile-details panel">
        <div><dt>Имя</dt><dd>{profile.display_name}</dd></div>
        <div><dt>Учётная запись</dt><dd>{profile.email}</dd></div>
        <div><dt>Сессия действует до</dt><dd><time dateTime={profile.session_expires_at}>
          {new Date(profile.session_expires_at).toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })}
        </time></dd></div>
      </dl>
    </section>}
    {activeSection === 'Чаты' && <Chats people={people ?? []} userId={user.id} directRecipient={directRecipient}
      request={request} fail={fail} clearError={() => setError('')} />}
    {activeSection === 'Входящая почта' && <Inbox id={articleId} people={recipients}
      openArticle={id => open('Входящая почта', id)} openTask={id => open('Поручения', id)} fail={fail} request={request} />}
    {activeSection === 'Поручения' && <Tasks id={taskId} user={user} openTask={id => open('Поручения', id)}
      notices={notices} fail={fail} request={request} people={people} canCreate={profile.can_create_tasks === true} />}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);

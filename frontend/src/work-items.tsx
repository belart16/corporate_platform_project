import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { Request } from './chat-history';
import { Badge, CloseButton, Dialog, Feedback, Icon, SearchField } from './ui';
import './fjord-work-items.css';

type Person = { id: string; display_name: string };
type Mail = { id: string; mailbox: string; subject: string; sender?: string | null; created_at?: string | null };
type Materials = { mailbox: string; subject: string; body: string; files: { id: number; filename: string }[] };
type Article = Mail & Materials & { canAssign: boolean; canReply: boolean; assignees?: Person[] };
type TaskFile = { id: string; filename: string; size: number };
type Task = { id: string; creator_id: string; assignee_id: string; creator_name?: string; assignee_name?: string;
  source_id: string | null; instruction: string; due_at: string; result: string | null; result_at: string | null;
  result_files?: TaskFile[]; instruction_files?: TaskFile[] };
type Notice = { task_id: string };
type TaskPage = { items: Task[]; hasMore: boolean };
type TaskScope = 'mine' | 'set' | 'all';
type MailAction = 'assign' | 'reply';
const dateFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const mailDateFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });

function DateTime({ value, compact = false }: { value: string; compact?: boolean }) {
  const date = new Date(value);
  return <time dateTime={value}>{(compact ? mailDateFormat : dateFormat).format(date)}, {timeFormat.format(date)}</time>;
}

function itemButton(list: HTMLElement | null, id: string) {
  return list?.querySelector<HTMLButtonElement>(`[data-item-id="${CSS.escape(id)}"]`);
}

function useDetailReturn(id: string | null) {
  const list = useRef<HTMLElement>(null);
  const previous = useRef(id);
  useEffect(() => {
    if (!id && previous.current) {
      const row = itemButton(list.current, previous.current);
      (row ?? list.current?.querySelector<HTMLInputElement>('input[type="search"]'))?.focus({ preventScroll: true });
    }
    previous.current = id;
  }, [id]);
  return list;
}

function Recipient({ people }: { people: Person[] }) {
  return <select name="recipient" defaultValue="" required>
    <option value="" disabled>Выберите сотрудника</option>
    {people.map(person => <option value={person.id} key={person.id}>{person.display_name}</option>)}
  </select>;
}

const taskFileLimits = 'До 5 файлов, всего до 100 МиБ.';

function taskFileError(files: File[]) {
  return files.length > 5 ? 'Приложите не более пяти файлов.' :
    files.reduce((total, file) => total + file.size, 0) > 100 * 1024 * 1024 ? 'Вложения вместе превышают 100 МиБ.' : '';
}

function taskRequest(payload: object, files: File[]) {
  if (!files.length) return payload;
  const data = new FormData();
  for (const file of files) data.append('file', file, 'upload');
  data.set('payload', JSON.stringify({ ...payload, filenames: files.map(file => file.name) }));
  return data;
}

function TaskFilePicker({ label, files, change, disabled }: { label: string; files: File[]; change: (files: File[]) => void; disabled: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  const error = taskFileError(files);
  return <>
    <button type="button" className="secondary" disabled={disabled} aria-description={taskFileLimits}
      onClick={() => picker.current?.click()}><Icon name="clip" />Добавить файлы</button>
    <input ref={picker} type="file" multiple hidden disabled={disabled} aria-label={label} onChange={event => {
      change([...files, ...Array.from(event.currentTarget.files ?? [])]);
      event.currentTarget.value = '';
    }} />
    {files.length > 0 && <ul className="fjord-task-selected-files" aria-label={`Выбранные ${label.toLocaleLowerCase('ru-RU')}`}>
      {files.map((file, index) => <li key={`${index}:${file.name}`}>
        <span>{file.name}</span>
        <button type="button" className="secondary icon-button" disabled={disabled} aria-label={`Удалить ${file.name}`}
          onClick={() => change(files.filter((_, position) => position !== index))}><Icon name="close" /></button>
      </li>)}
    </ul>}
    {error && <Feedback tone="error">{error}</Feedback>}
  </>;
}

function TaskFields({ people, article, files, change, disabled }: { people: Person[]; article?: Article; files: File[];
  change: (files: File[]) => void; disabled: boolean }) {
  return <>
    <label>Исполнитель<Recipient people={people} /></label>
    <label>Инструкция<textarea name="instruction" maxLength={4000} required disabled={disabled} /></label>
    <label>Срок<input type="datetime-local" name="dueAt" required disabled={disabled} /></label>
    {!!article?.files.length && <fieldset><legend>Материалы для исполнителя</legend>
      {article.files.map(file => <label className="check" key={file.id}>
        <input type="checkbox" name="files" value={file.id} defaultChecked disabled={disabled} />{file.filename}
      </label>)}
    </fieldset>}
    <TaskFilePicker label="Файлы поручения" files={files} change={change} disabled={disabled} />
  </>;
}

function taskPayload(data: FormData, sourceId?: string) {
  const due = new Date(String(data.get('dueAt')));
  if (!Number.isFinite(due.valueOf())) throw new Error('Укажите срок');
  return { ...(sourceId ? { sourceId } : {}), assigneeId: data.get('recipient'), instruction: data.get('instruction'),
    dueAt: due.toISOString(), attachmentIds: data.getAll('files').map(Number) };
}

type WorkRequestIntent = { data: string; files: File[]; key: string };

function requestIntent(payload: object, files: File[], prior?: WorkRequestIntent) {
  const data = JSON.stringify(payload);
  return prior?.data === data && prior.files.length === files.length && prior.files.every((file, index) => file === files[index])
    ? prior : { data, files, key: crypto.randomUUID() };
}

export function Inbox({ id, people, openArticle, openTask, fail, request }: {
  id: string | null; people: Person[]; openArticle: (id?: string) => void; openTask: (id: string) => void;
  fail: (error: unknown) => void; request: Request;
}) {
  const [mail, setMail] = useState<Mail[]>();
  const [opened, setOpened] = useState<{ id: string; article?: Article }>();
  const [box, setBox] = useState('');
  const [query, setQuery] = useState('');
  const list = useDetailReturn(id);

  useEffect(() => {
    let active = true;
    void request<Mail[]>('/mail/articles').then(items => { if (active) setMail(items); }).catch(error => {
      if (active) { setMail([]); fail(error); }
    });
    return () => { active = false; };
  }, [request, fail]);

  useEffect(() => {
    if (!id) { setOpened(undefined); return; }
    let active = true;
    void request<Article>('/mail/articles/' + id).then(article => { if (active) setOpened({ id, article }); }).catch(error => {
      if (active) { setOpened({ id }); fail(error); }
    });
    return () => { active = false; };
  }, [id, request, fail]);

  const boxes = [...new Set(mail?.map(item => item.mailbox))].sort((a, b) => a.localeCompare(b, 'ru'));
  const search = query.trim().toLocaleLowerCase('ru-RU');
  const filtered = mail?.filter(item => (!box || item.mailbox === box) &&
    [item.subject, item.sender].some(value => value?.toLocaleLowerCase('ru-RU').includes(search)));
  const article = id && opened?.id === id ? opened.article : undefined;
  const pending = Boolean(id && opened?.id !== id);

  return <section className={`fjord-mail${id ? ' fjord-mail--detail' : ''}`}>
    <h2 className="sr-only">Входящая почта</h2>
    <div className="panel fjord-mail-work">
      <section ref={list} className="fjord-mail-list" aria-label="Список писем">
        <div className="fjord-mail-tools">
          <SearchField label="Поиск по загруженным письмам" placeholder="Поиск по письмам" value={query}
            onChange={event => setQuery(event.target.value)} />
          {boxes.length > 1 && <label className="fjord-mailbox">
            <span className="sr-only">Почтовый ящик</span>
            <select value={box} onChange={event => setBox(event.target.value)}>
              <option value="">Все доступные ящики</option>
              {boxes.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>}
        </div>
        <div className="pane-scroll fjord-mail-rows">
          {!mail ? <Feedback>Загрузка писем…</Feedback> :
            !mail.length ? <Feedback tone="empty">Нет доступных писем.</Feedback> :
            !filtered?.length ? <Feedback tone="empty">Нет писем по выбранному ящику или запросу.</Feedback> :
            <ul>{filtered.map(item => <li key={item.id}>
              <button type="button" className="fjord-mail-row" data-item-id={item.id} aria-current={item.id === id ? 'true' : undefined}
                onClick={() => openArticle(item.id)}>
                <strong>{item.subject}</strong>
                <span className="fjord-mail-metadata">
                  <small>{item.sender || item.mailbox}</small>
                  {item.created_at && <DateTime value={item.created_at} compact />}
                </span>
              </button>
            </li>)}</ul>}
        </div>
      </section>
      {article ? <MailReader key={article.id} article={article} people={people} back={() => openArticle()} openTask={openTask}
        request={request} fail={fail} /> :
        <div className="fjord-mail-reader">
          {id && <div className="fjord-work-actions fjord-mail-actions"><CloseButton label="Закрыть письмо" onClick={() => openArticle()} /></div>}
          <div className="fjord-work-empty">{pending ? <Feedback>Загрузка письма…</Feedback> :
            !id && <Feedback tone="empty">Выберите письмо.</Feedback>}</div>
        </div>}
    </div>
  </section>;
}

function MailReader({ article, people, back, openTask, request, fail }: {
  article: Article; people: Person[]; back: () => void; openTask: (id: string) => void;
  request: Request; fail: (error: unknown) => void;
}) {
  const [mode, setMode] = useState<MailAction>();
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState('');
  const [intent, setIntent] = useState<WorkRequestIntent>();
  const [taskFiles, setTaskFiles] = useState<File[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const replyAction = useRef<HTMLButtonElement>(null);
  const assignAction = useRef<HTMLButtonElement>(null);
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    if (matchMedia('(width < 48rem)').matches) heading.current?.focus();
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (mode) form.current?.querySelector<HTMLElement>('select, textarea')?.focus();
  }, [mode]);

  async function submit(event: FormEvent<HTMLFormElement>, mode: MailAction) {
    event.preventDefault();
    if (sending) return;
    const data = new FormData(event.currentTarget);
    const files = mode === 'assign' ? taskFiles : [];
    if (taskFileError(files)) return;
    setSending(true);
    try {
      const payload = mode === 'reply' ? { sourceId: article.id, body: data.get('body'), confirmed: data.has('confirmed') }
        : taskPayload(data, article.id);
      const pending = requestIntent(payload, files, intent);
      setIntent(pending);
      const result = await request<{ id: string; status: string }>(mode === 'reply' ? '/mail/replies' : '/tasks', 'POST',
        taskRequest(payload, files), pending.key);
      if (!active.current) return;
      if (mode === 'reply') {
        setStatus(result.status === 'accepted' ? 'Zammad принял ответ.' : 'Требуется проверить доставку.');
        setMode(undefined);
        heading.current?.focus();
      } else {
        openTask(result.id);
      }
    } catch (error) {
      if (active.current) fail(error);
    } finally { if (active.current) setSending(false); }
  }

  return <article className="fjord-mail-reader" aria-label="Письмо">
    <header className="fjord-work-actions fjord-mail-actions">
      <div className="fjord-mail-summary">
        <h3 ref={heading} tabIndex={-1}>{article.subject}</h3>
        <span className="meta">{article.mailbox}</span>
      </div>
      {article.canReply && <button ref={replyAction} type="button" disabled={sending} aria-expanded={mode === 'reply'}
        onClick={() => setMode(mode === 'reply' ? undefined : 'reply')}>Ответить</button>}
      {article.canAssign && <button ref={assignAction} type="button" className="secondary" disabled={sending} aria-expanded={mode === 'assign'}
        onClick={() => setMode(mode === 'assign' ? undefined : 'assign')}>Создать поручение</button>}
      <CloseButton label="Закрыть письмо" onClick={back} />
    </header>
    <div className="pane-scroll fjord-letter" tabIndex={0} role="region" aria-label="Содержимое письма">
      {(article.sender || article.created_at) && <dl className="fjord-facts">
        {article.sender && <><dt>От</dt><dd>{article.sender}</dd></>}
        {article.created_at && <><dt>Дата</dt><dd><DateTime value={article.created_at} /></dd></>}
      </dl>}
      {status && <Feedback>{status}</Feedback>}
      {mode && <form className="fjord-letter-form" aria-labelledby="fjord-mail-form-heading" ref={form} key={mode}
        onSubmit={event => void submit(event, mode)}>
        {mode === 'reply' ? <>
          <h4 id="fjord-mail-form-heading">Ответ на тестовое письмо</h4>
          <label>Текст ответа<textarea name="body" maxLength={4000} required disabled={sending} /></label>
          <label className="check"><input type="checkbox" name="confirmed" required disabled={sending} />Подтверждаю отправку в тестовый ящик</label>
        </> : <>
          <h4 id="fjord-mail-form-heading">Новое поручение</h4>
          <TaskFields people={article.assignees ?? people} article={article} files={taskFiles} change={setTaskFiles} disabled={sending} />
        </>}
        <div className="fjord-actions">
          <button disabled={sending || (mode === 'assign' && Boolean(taskFileError(taskFiles)))}>
            {mode === 'reply' ? 'Отправить ответ' : 'Назначить поручение'}</button>
          <button type="button" className="secondary" disabled={sending} onClick={() => {
            setMode(undefined);
            (mode === 'reply' ? replyAction : assignAction).current?.focus();
          }}>Отмена</button>
        </div>
      </form>}
      <p className="content fjord-letter-body">{article.body}</p>
      {article.files.length > 0 && <>
        <h4>Вложения</h4>
        <ul className="fjord-file-list">{article.files.map(file => <li key={file.id}>
          <a href={`/api/v1/mail/articles/${article.id}/files/${file.id}`} download={file.filename}><Icon name="clip" />{file.filename}</a>
        </li>)}</ul>
      </>}
    </div>
  </article>;
}

const scopes: { id: TaskScope; label: string }[] = [
  { id: 'mine', label: 'Назначено мне' }, { id: 'set', label: 'Поставлено мной' }, { id: 'all', label: 'Доступные поручения' }
];

function taskState(task: Task, now: number) {
  if (task.result !== null || task.result_at) return 'Результат представлен';
  return Date.parse(task.due_at) < now ? 'Просрочено' : 'Ожидает результата';
}

export function Tasks({ id, user, people = [], openTask, notices, fail, request, canCreate }: {
  id: string | null; user: Person; people?: Person[]; openTask: (id?: string) => void; notices: Notice[];
  fail: (error: unknown) => void; request: Request; canCreate: boolean;
}) {
  const [loaded, setLoaded] = useState<{ path: string; data: TaskPage | null }>();
  const [opened, setOpened] = useState<{ id: string; task?: Task }>();
  const [scope, setScope] = useState<TaskScope>();
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState('');
  const [overdue, setOverdue] = useState(false);
  const [latestFirst, setLatestFirst] = useState(false);
  const [creating, setCreating] = useState(false);
  const [taskRevision, setTaskRevision] = useState(0);
  const list = useDetailReturn(id);
  const taskScroll = useRef<HTMLDivElement>(null);
  const selectionPosition = useRef<{ id: string; top: number } | undefined>(undefined);
  const now = Date.now();
  const newestNotice = notices[0]?.task_id;
  const search = query.trim();
  const activeScope = scope ?? 'mine';
  const params = new URLSearchParams({ page: String(page), scope: activeScope, sort: latestFirst ? 'late' : 'soon' });
  if (search) params.set('q', search);
  if (overdue) params.set('overdue', 'true');
  const tasksPath = '/tasks?' + params;
  const taskPage = loaded?.path === tasksPath ? loaded.data : undefined;

  useLayoutEffect(() => {
    const scroll = taskScroll.current;
    const position = selectionPosition.current;
    if (!scroll || !position) return;
    if ((!id || id === position.id) && scroll.clientHeight) {
      const row = itemButton(scroll, position.id);
      if (row) scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - position.top;
    }
    if (id !== position.id) selectionPosition.current = undefined;
  }, [id]);

  useLayoutEffect(() => { if (taskScroll.current) taskScroll.current.scrollTop = 0; }, [tasksPath]);

  useEffect(() => {
    let active = true;
    void request<TaskPage>(tasksPath).then(data => {
      if (!active) return;
      setLoaded({ path: tasksPath, data });
      if (page > 1 && data.items.length === 0) setPage(1);
      if (page === 1 && !search && !overdue) setScope(current => current ?? (data.items.length ? 'mine' : 'all'));
    }).catch(error => { if (active) { setLoaded({ path: tasksPath, data: null }); fail(error); } });
    return () => { active = false; };
  }, [tasksPath, page, search, overdue, request, fail, taskRevision, newestNotice]);

  useEffect(() => { if (!canCreate) setCreating(false); }, [canCreate]);

  useEffect(() => {
    if (!id) { setOpened(undefined); return; }
    let active = true;
    void request<Task>('/tasks/' + id).then(task => { if (active) setOpened({ id, task }); }).catch(error => {
      if (active) { setOpened({ id }); fail(error); }
    });
    return () => { active = false; };
  }, [id, request, fail]);

  const names = new Map(people.map(person => [person.id, person.display_name]));
  names.set(user.id, user.display_name);
  function creator(task: Task) { return task.creator_name || names.get(task.creator_id); }
  function assignee(task: Task) { return task.assignee_name || names.get(task.assignee_id); }
  const task = opened?.id === id ? opened.task : undefined;

  function updateTask(value: Task) {
    setOpened(current => current?.id === value.id ? { id: value.id, task: value } : current);
    setTaskRevision(value => value + 1);
  }

  function selectTask(itemId: string, button: HTMLButtonElement) {
    const scroll = taskScroll.current;
    if (scroll) {
      selectionPosition.current = {
        id: itemId, top: button.getBoundingClientRect().top - scroll.getBoundingClientRect().top
      };
    }
    openTask(itemId);
  }

  return <section className={`fjord-tasks${id ? ' fjord-tasks--detail' : ''}`}>
    <h2 className="sr-only">Поручения</h2>
    <section ref={list} className="fjord-task-main" aria-label="Список поручений">
      <div className="workspace-filters" role="group" aria-label="Категории поручений">
        {scopes.map(item => <button type="button" className="secondary" key={item.id}
          aria-pressed={activeScope === item.id} onClick={() => { setScope(item.id); setPage(1); }}>{item.label}</button>)}
        {canCreate && <button className="fjord-task-create" type="button" onClick={() => setCreating(true)}>
          <Icon name="plus" />Создать поручение</button>}
      </div>
      <div className="fjord-task-tools">
        <SearchField label="Поиск по поручениям" maxLength={200} value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} />
        <label className="check"><input type="checkbox" checked={overdue} onChange={event => {
          setOverdue(event.target.checked); setPage(1);
        }} />Просроченные</label>
        <label className="fjord-task-sort"><span className="sr-only">Сортировка по сроку</span>
          <select value={latestFirst ? 'late' : 'soon'} onChange={event => { setLatestFirst(event.target.value === 'late'); setPage(1); }}>
            <option value="soon">Сначала ближайшие сроки</option><option value="late">Сначала поздние сроки</option>
          </select>
        </label>
      </div>
      <div ref={taskScroll} className="panel pane-scroll fjord-task-list">
        {taskPage === undefined ? <Feedback>Загрузка поручений…</Feedback> : taskPage && (taskPage.items.length === 0 ?
          <Feedback tone="empty">{search || overdue ? 'Поручения по выбранным параметрам не найдены.' : 'Нет доступных поручений.'}</Feedback> : <>
            <div className="fjord-task-grid fjord-task-list-head" aria-hidden="true">
              <span>Поручение</span><span>Статус</span><span>Кто поручил</span><span>Кому поручено</span><span>Срок</span>
            </div>
            <ul>{taskPage.items.map(item => <li key={item.id}>
              <button type="button" className="fjord-task-grid fjord-task-row" data-item-id={item.id}
                aria-current={item.id === id ? 'true' : undefined} onClick={event => selectTask(item.id, event.currentTarget)}>
                <span className="fjord-task-title"><strong>{item.instruction}</strong>
                  {notices.some(notice => notice.task_id === item.id) && <small>Вам назначено</small>}
                </span>
                <TaskBadge status={taskState(item, now)} />
                <span className="fjord-task-person"><small>Кто поручил</small>{creator(item) || 'Имя недоступно'}</span>
                <span className="fjord-task-person"><small>Кому поручено</small>{assignee(item) || 'Имя недоступно'}</span>
                <span className="fjord-task-deadline"><small>Срок</small><DateTime value={item.due_at} /></span>
              </button>
            </li>)}</ul>
          </>)}
      </div>
      {(page > 1 || taskPage?.hasMore) && <nav className="fjord-task-pages" aria-label="Страницы поручений">
        <button className="secondary" type="button" disabled={page === 1 || !taskPage} onClick={() => setPage(current => current - 1)}>Предыдущая</button>
        <span>Страница {page}</span>
        <button className="secondary" type="button" disabled={!taskPage?.hasMore} onClick={() => setPage(current => current + 1)}>Следующая</button>
      </nav>}
    </section>
    {id && <article className="panel fjord-task-detail" aria-label="Поручение">
      <div className="fjord-work-actions fjord-task-detail-actions" role="group" aria-label="Управление поручением">
        {task && <TaskBadge status={taskState(task, now)} />}
        <CloseButton label="Закрыть поручение" onClick={() => openTask()} />
      </div>
      <div className="pane-scroll fjord-task-detail-body" key={id}>
        {opened?.id !== id ? <Feedback>Загрузка поручения…</Feedback> : task &&
          <TaskDetails task={task} user={user} creator={creator(task)} assignee={assignee(task)}
            request={request} fail={fail} update={updateTask} />}
      </div>
    </article>}
    {creating && canCreate && <CreateTask request={request} fail={fail} close={() => setCreating(false)} created={taskId => {
      setCreating(false);
      setScope('set');
      setPage(1);
      setTaskRevision(value => value + 1);
      openTask(taskId);
    }} />}
  </section>;
}

function CreateTask({ request, fail, close, created }: { request: Request; fail: (error: unknown) => void;
  close: () => void; created: (id: string) => void }) {
  const [people, setPeople] = useState<Person[]>();
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const intent = useRef<WorkRequestIntent>(undefined);
  function report(error: unknown) {
    if (error instanceof Error && 'status' in error && error.status === 401) fail(error);
    else setError(error instanceof Error ? error.message : 'Не удалось создать поручение.');
  }
  useEffect(() => {
    let active = true;
    void request<Person[]>('/tasks/assignees').then(items => { if (active) setPeople(items); })
      .catch(error => { if (active) { setPeople([]); report(error); } });
    return () => { active = false; };
  }, [request, fail]);

  return <Dialog title="Новое поручение" close={() => { if (!busy) close(); }}>
    {!people && <Feedback>Загрузка сотрудников…</Feedback>}
    {error && <Feedback tone="error">{error}</Feedback>}
    {!!people?.length && <form className="fjord-task-form" aria-label="Новое поручение" onSubmit={async event => {
      event.preventDefault();
      if (busy || taskFileError(files)) return;
      const data = new FormData(event.currentTarget);
      setBusy(true);
      setError('');
      try {
        const payload = taskPayload(data);
        const pending = requestIntent(payload, files, intent.current);
        intent.current = pending;
        created((await request<{ id: string }>('/tasks', 'POST', taskRequest(payload, files), pending.key)).id);
      } catch (error) { report(error); }
      finally { setBusy(false); }
    }}>
      <TaskFields people={people} files={files} change={setFiles} disabled={busy} />
      <div className="fjord-actions"><button className="secondary" type="button" disabled={busy} onClick={close}>Отмена</button>
        <button disabled={busy || Boolean(taskFileError(files))}>Назначить поручение</button></div>
    </form>}
  </Dialog>;
}

function TaskBadge({ status }: { status: ReturnType<typeof taskState> }) {
  return <span className={status === 'Просрочено' ? 'fjord-task-late' : undefined}>
    <Badge tone={status === 'Результат представлен' ? 'success' : 'neutral'}>{status}</Badge>
  </span>;
}

function TaskDetails({ task, user, creator, assignee, request, fail, update }: {
  task: Task; user: Person; creator?: string; assignee?: string;
  request: Request; fail: (error: unknown) => void; update: (task: Task) => void;
}) {
  const [showMaterials, setShowMaterials] = useState(false);
  const [sending, setSending] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [result, setResult] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const path = `/tasks/${task.id}`;
  const canSubmit = !sending && !taskFileError(files) && Boolean(result.trim() || files.length);

  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    const data = taskRequest({ result: result.trim() ? result : undefined }, files);
    setSending(true);
    try {
      await request(path + '/result', 'POST', data);
      update(await request<Task>(path));
    } catch (error) { fail(error); }
    finally { setSending(false); }
  }

  return <>
    <h3 ref={heading} tabIndex={-1} className="content">{task.instruction}</h3>
    <dl className="fjord-facts">
      <dt>Кто поручил</dt><dd>{creator || 'Имя недоступно'}</dd>
      <dt>Кому поручено</dt><dd>{assignee || 'Имя недоступно'}</dd>
      <dt>Срок</dt><dd><DateTime value={task.due_at} /></dd>
    </dl>
    {!!task.instruction_files?.length && <ul className="fjord-file-list fjord-task-instruction-files" aria-label="Файлы поручения">
      {task.instruction_files.map(file => <li key={file.id}>
        <a href={`/api/v1${path}/instruction/files/${file.id}`} download={file.filename}><Icon name="clip" />{file.filename}</a>
      </li>)}
    </ul>}
    {task.source_id && <>
      <button type="button" className="secondary" aria-expanded={showMaterials} onClick={() => setShowMaterials(value => !value)}>
        {showMaterials ? 'Скрыть материалы письма' : 'Открыть материалы письма'}
      </button>
      {showMaterials && <TaskMaterials id={task.id} request={request} fail={fail} />}
    </>}
    {(task.result !== null || task.result_at) ? <section className="fjord-task-result">
      <h4>Результат</h4>
      {task.result_at && <p className="meta"><DateTime value={task.result_at} /></p>}
      {task.result && <p className="content">{task.result}</p>}
      {!!task.result_files?.length && <ul className="fjord-file-list" aria-label="Вложения результата">
        {task.result_files.map(file => <li key={file.id}>
          <a href={`/api/v1${path}/result/files/${file.id}`} download={file.filename}><Icon name="clip" />{file.filename}</a>
        </li>)}
      </ul>}
    </section> : task.assignee_id === user.id && <form onSubmit={event => void submit(event)}>
      <label>Результат<textarea name="result" maxLength={4000} value={result} disabled={sending}
        onChange={event => setResult(event.target.value)} /></label>
      <TaskFilePicker label="Файлы результата" files={files} change={setFiles} disabled={sending} />
      <button disabled={!canSubmit}>{sending ? 'Отправка…' : 'Представить результат'}</button>
    </form>}
  </>;
}

function TaskMaterials({ id, request, fail }: { id: string; request: Request; fail: (error: unknown) => void }) {
  const [materials, setMaterials] = useState<Materials | null>();
  const path = `/tasks/${id}/materials`;
  useEffect(() => {
    let active = true;
    void request<Materials>(path).then(value => { if (active) setMaterials(value); }).catch(error => {
      if (active) { setMaterials(null); fail(error); }
    });
    return () => { active = false; };
  }, [path, request, fail]);

  if (materials === undefined) return <Feedback>Загрузка материалов…</Feedback>;
  if (!materials) return null;
  return <section className="panel fjord-task-materials" aria-label="Материалы поручения">
    <h4>{materials.subject}</h4>
    <p className="meta">{materials.mailbox}</p>
    <p className="content fjord-letter-body">{materials.body}</p>
    {materials.files.length ? <ul className="fjord-file-list" aria-label="Вложения поручения">{materials.files.map(file => <li key={file.id}>
      <a href={`/api/v1${path}/files/${file.id}`} download={file.filename}>{file.filename}</a>
    </li>)}</ul> : <p>В этом поручении нет доступных вложений.</p>}
  </section>;
}

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Badge, Dialog, Feedback } from './ui';

const labels = {
  mail_read: 'Чтение ящика', mail_reply: 'Ответ из ящика', mail_assign: 'Назначение поручений из ящика',
  department_tasks: 'Просмотр поручений отдела', mail_material: 'Статья и выбранные файлы',
  department_channels: 'Управление каналами отдела', task_create: 'Создание поручений без письма'
};
type Operation = keyof typeof labels;
type Person = { id: string; display_name: string; email: string; department_id: string | null; staff_role: string | null; active: boolean };
type Scope = { operation: Operation; group_id: string | null; department_id: string };
type Assignment = { id: string; user_id: string; operation: Operation; mailbox: string | null; department: string | null;
  source_id?: string | null; attachment_ids?: string[]; revoked_at: string | null; issuer_name?: string | null; applicable?: boolean };
type Catalog = { director: boolean; scopes: Scope[]; people: Person[]; departments: { id: string; name: string }[];
  mailboxes: { group_id: string; address: string }[]; grants: Assignment[]; delegations: Assignment[] };
type Mail = { id: string; mailbox: string; subject: string };
type Attachment = { id: number; filename: string };
type Request = <T>(path: string, method?: string, data?: unknown) => Promise<T>;
const endpoint = '/permissions';

export function Permissions({ personId, request, fail }: { personId?: string; request: Request; fail: (error: unknown) => void }) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [selection, setSelected] = useState('');
  const selected = personId ?? selection;
  const [mode, setMode] = useState<'grant' | 'delegation'>();
  const [pendingRevoke, setPendingRevoke] = useState<{ path: string; operation: Operation; object?: string }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const load = useCallback(async () => setCatalog(await request<Catalog>(endpoint)), [request]);
  useEffect(() => { void load().catch(fail); }, [load, fail]);

  async function mutate(path: string, data: unknown, notice: string) {
    setBusy(true);
    setMessage('');
    try {
      await request(endpoint + path, 'POST', data);
      await load();
      setMode(undefined);
      setPendingRevoke(undefined);
      setMessage(notice);
    } catch (error) { fail(error); }
    finally { setBusy(false); }
  }

  const employee = catalog?.people.find(person => person.id === selected);
  const relevantScopes = catalog?.scopes.filter(scope => scope.department_id === employee?.department_id) ?? [];
  const operations = (Object.keys(labels) as Operation[]).filter(operation =>
    (catalog?.director || relevantScopes.some(scope => scope.operation === operation)) &&
    (operation !== 'task_create' || mode === 'grant') &&
    (operation !== 'department_channels' || mode === 'delegation') &&
    (operation !== 'department_tasks' || mode === 'delegation' || employee?.staff_role === 'head'));

  function records(items: Assignment[], delegation: boolean) {
    return <ul className="entries">{items.filter(item => item.user_id === selected).map(item => {
      const object = [item.mailbox, item.department].filter(Boolean).join(', ');
      return <li className="panel permission-record" key={item.id}>
        <div><strong>{labels[item.operation]}</strong>{object && <span className="meta">{object}</span>}
          {item.source_id && <a className="meta" href={`/?article=${item.source_id}`}>Открыть статью{item.attachment_ids?.length ? `, файлов ${item.attachment_ids.length}` : ''}</a>}
          <span className="meta"><Badge tone={item.revoked_at || item.applicable === false ? 'neutral' : 'success'}>
            {item.revoked_at ? 'Отозвано' : item.applicable === false ? 'Не применяется' : 'Действует'}</Badge>
            {!delegation && <span className="meta">{item.issuer_name ?? 'Начальная настройка'}</span>}</span>
        </div>
        {!item.revoked_at && <button className="secondary" type="button" disabled={busy}
          onClick={() => setPendingRevoke({ path: `/${delegation ? 'delegations' : 'grants'}/${item.id}/revoke`,
            operation: item.operation, object })}>Отозвать</button>}
      </li>;
    })}</ul>;
  }

  return <section className="staff" aria-labelledby="permissions-title">
    {personId ? <h4 id="permissions-title" className="sr-only">Права доступа</h4> : <h2 id="permissions-title">Права доступа</h2>}
    {(message || !catalog) && <Feedback>{message || 'Загрузка прав…'}</Feedback>}
    {catalog && !personId && <label>Сотрудник<select value={selected} onChange={event => {
      setSelected(event.target.value); setMode(undefined); setPendingRevoke(undefined); setMessage('');
    }}>
      <option value="">Выберите сотрудника</option>
      {catalog.people.map(person => <option key={person.id} value={person.id}>
        {person.display_name}, {person.email}{person.active ? '' : ', заблокирован'}
      </option>)}
    </select></label>}
    {catalog && personId && !employee && <Feedback tone="empty">Права сотрудника недоступны.</Feedback>}
    {catalog && employee && <div className="permission-card">
      <div className="staff-actions">
        <button type="button" disabled={busy || !employee.active} onClick={() => setMode('grant')}>Выдать право</button>
        {catalog.director && <button className="secondary" type="button" disabled={busy || !employee.active}
          onClick={() => setMode('delegation')}>Делегировать выдачу прав</button>}
      </div>
      {mode && <PermissionForm key={mode + selected} mode={mode} catalog={catalog} scopes={relevantScopes} employee={employee}
        operations={operations} request={request} fail={fail} busy={busy} cancel={() => setMode(undefined)}
        submit={data => void mutate(mode === 'grant' ? '/grants' : '/delegations', data,
          mode === 'grant' ? 'Право выдано' : 'Полномочие делегировано')} />}
      {pendingRevoke && <Dialog title="Отзыв назначения" close={() => {
        if (!busy) setPendingRevoke(undefined);
      }}><form onSubmit={event => {
        event.preventDefault(); void mutate(pendingRevoke.path, undefined, 'Назначение отозвано');
      }}>
        <p>{labels[pendingRevoke.operation]} {pendingRevoke.object}</p>
        <div className="staff-actions">
          <button disabled={busy}>Подтвердить отзыв</button>
          <button className="secondary" type="button" disabled={busy} onClick={() => setPendingRevoke(undefined)}>Отмена</button>
        </div>
      </form></Dialog>}
      <h3>Назначенные права</h3>
      {catalog.grants.some(item => item.user_id === selected) ? records(catalog.grants, false) : <p>Права ещё не назначены.</p>}
      {catalog.director && <><h3>Делегированные полномочия</h3>
        {catalog.delegations.some(item => item.user_id === selected) ? records(catalog.delegations, true) : <p>Полномочия ещё не делегированы.</p>}</>}
    </div>}
  </section>;
}

function PermissionForm({ mode, catalog, scopes, employee, operations, request, fail, busy, cancel, submit }: {
  mode: 'grant' | 'delegation'; catalog: Catalog; scopes: Scope[]; employee: Person; operations: Operation[];
  request: Request; fail: (error: unknown) => void; busy: boolean; cancel: () => void; submit: (data: unknown) => void;
}) {
  const [operation, setOperation] = useState(operations[0]);
  const [group, setGroup] = useState('');
  const [source, setSource] = useState('');
  const [articles, setArticles] = useState<Mail[]>([]);
  const [files, setFiles] = useState<Attachment[]>();
  const [department, setDepartment] = useState('');
  const material = mode === 'grant' && operation === 'mail_material';
  const departmentOperation = operation === 'department_tasks' || operation === 'department_channels';
  const mailboxOperation = !departmentOperation && operation !== 'task_create';
  const groups = catalog.mailboxes.filter(box => catalog.director || scopes.some(scope =>
    scope.operation === operation && scope.group_id === box.group_id));
  const selectedGroup = groups.find(box => box.group_id === group) ?? groups[0];

  useEffect(() => {
    if (!material) return;
    let active = true;
    void request<Mail[]>('/mail/articles').then(items => { if (active) setArticles(items); }).catch(error => { if (active) fail(error); });
    return () => { active = false; };
  }, [material, request, fail]);
  useEffect(() => {
    setFiles(undefined);
    if (!source) return;
    let active = true;
    void request<{ files: Attachment[] }>(`/mail/articles/${source}`).then(item => { if (active) setFiles(item.files); })
      .catch(error => { if (active) fail(error); });
    return () => { active = false; };
  }, [source, request, fail]);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedGroup && mailboxOperation) return;
    const data = new FormData(event.currentTarget);
    submit({ userId: employee.id, operation, ...(mailboxOperation ? { groupId: selectedGroup?.group_id } : {}),
      ...(mode === 'delegation' ? { departmentId: department } : departmentOperation ? { departmentId: employee.department_id } : {}),
      ...(material ? { sourceId: source, attachmentIds: data.getAll('files').map(Number) } : {}) });
  }

  return <form className="panel" onSubmit={save}>
    <h3>{mode === 'grant' ? 'Новое право' : 'Новое делегирование'}</h3>
    <label>Операция<select value={operation ?? ''} onChange={event => {
      setOperation(event.target.value as Operation); setGroup(''); setSource('');
    }}>
      {operations.map(value => <option key={value} value={value}>{labels[value]}</option>)}
    </select></label>
    {mode === 'delegation' && <label>Подразделение получателей<select required value={department} onChange={event => setDepartment(event.target.value)}>
      <option value="">Выберите подразделение</option>
      {catalog.departments.map(unit => <option key={unit.id} value={unit.id}>{unit.name}</option>)}
    </select></label>}
    {mailboxOperation && <label>Общий ящик<select value={selectedGroup?.group_id ?? ''} onChange={event => {
      setGroup(event.target.value); setSource('');
    }}>
      {groups.map(box => <option key={box.group_id} value={box.group_id}>{box.address}</option>)}
    </select></label>}
    {material && <label>Письмо<select required value={source} onChange={event => setSource(event.target.value)}>
      <option value="">Выберите письмо</option>
      {articles.filter(article => article.mailbox === selectedGroup?.address).map(article =>
        <option key={article.id} value={article.id}>{article.subject}</option>)}
    </select></label>}
    {material && !!files?.length && <fieldset><legend>Вложения для выдачи</legend>
      {files.map(file => <label className="check" key={file.id}><input type="checkbox" name="files" value={file.id} />{file.filename}</label>)}
    </fieldset>}
    <div className="staff-actions">
      <button disabled={busy || !operation || (mailboxOperation && !selectedGroup) || (material && !files)}>
        {mode === 'grant' ? 'Сохранить право' : 'Сохранить полномочие'}
      </button>
      <button type="button" className="secondary" disabled={busy} onClick={cancel}>Отмена</button>
    </div>
  </form>;
}

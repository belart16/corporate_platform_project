import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ContactScope } from './contact-scope';
import { Avatar, Badge, CloseButton, Feedback } from './ui';

type Department = { id: string; name: string };
const roles = { employee: 'Сотрудник', head: 'Руководитель подразделения' };
const chatLabels = {
  pending: 'Подготовка', prepare_failed: 'Ошибка подготовки', ready: 'Подготовлен',
  revoking: 'Отзыв выполняется', revoke_failed: 'Ошибка отзыва', revoked: 'Доступ отозван',
  not_connected: 'Чат не подключён'
};
type Employee = {
  id: string; email: string; display_name: string; department_id: string | null;
  role: keyof typeof roles | null; active: boolean; chat_status: keyof typeof chatLabels;
};
type StaffRequest = <T>(path: string, method?: string, data?: unknown) => Promise<T>;
const employeePath = '/admin/employees';
const departmentPath = '/admin/departments';

export function Staff({ view, request, fail, clearError }: {
  view: 'people' | 'departments'; request: StaffRequest; fail: (error: unknown) => void; clearError: () => void;
}) {
  const [departments, setDepartments] = useState<Department[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [editingDepartment, setEditingDepartment] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const revision = useRef(0);
  const cardHeading = useRef<HTMLHeadingElement>(null);
  const listTrigger = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    const version = ++revision.current;
    try {
      const [units, people] = await Promise.all([
        request<Department[]>(departmentPath), request<Employee[]>(employeePath)
      ]);
      if (revision.current !== version) return;
      setDepartments(units);
      setEmployees(people);
      setLoaded(true);
    } catch (error) {
      if (revision.current === version) fail(error);
    }
  }, [request, fail]);

  useEffect(() => {
    let active = true;
    let poll: ReturnType<typeof setTimeout>;
    async function tick() {
      await load();
      if (active) poll = setTimeout(tick, 3000);
    }
    void tick();
    return () => { active = false; clearTimeout(poll); revision.current++; };
  }, [load]);

  async function mutate<T>(path: string, data: unknown, notice: string, done?: (result: T) => void) {
    setBusy(true);
    setMessage('');
    clearError();
    try {
      const result = await request<T>(path, 'POST', data);
      done?.(result);
      await load();
      setMessage(notice);
    } catch (error) { fail(error); }
    finally { setBusy(false); }
  }

  const selectedEmployee = employees.find(employee => employee.id === selected);
  const selectedDepartment = departments.find(department => department.id === editingDepartment);
  const employeeCardOpen = selected === 'new' || Boolean(selectedEmployee);
  useEffect(() => {
    if (employeeCardOpen || editingDepartment) cardHeading.current?.focus();
    else listTrigger.current?.focus({ preventScroll: true });
  }, [selected, employeeCardOpen, editingDepartment]);
  const departmentName = (id: string | null) => departments.find(department => department.id === id)?.name ?? 'Не назначено';

  function saveEmployee(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    if (selected === 'new') {
      void mutate<Employee>(employeePath, data, 'Сотрудник создан', employee => setSelected(employee.id));
    } else {
      void mutate(`${employeePath}/${selected}/update`, data, 'Изменения сотрудника сохранены');
    }
  }

  function saveDepartment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const path = selectedDepartment ? `${departmentPath}/${selectedDepartment.id}/rename` : departmentPath;
    void mutate(path, data, selectedDepartment ? 'Подразделение переименовано' : 'Подразделение добавлено',
      () => setEditingDepartment(null));
  }

  return <section aria-labelledby="staff-title" className="staff staff-settings">
    <h3 id="staff-title" className="sr-only">{view === 'people' ? 'Учётные записи' : 'Подразделения'}</h3>
    {(message || !loaded) && <Feedback>{message || 'Загрузка справочников…'}</Feedback>}

    {view === 'people' && loaded && <div className="staff-actions directory-toolbar">
      <div className="staff-filter"><label htmlFor="staff-filter">Фильтр по подразделению</label>
        <select id="staff-filter" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="">Все подразделения</option>
          {departments.map(unit => <option key={unit.id} value={unit.id}>{unit.name}</option>)}
        </select>
      </div>
      <button type="button" disabled={!departments.length || busy} onClick={event => {
        listTrigger.current = event.currentTarget; setSelected('new');
      }}>Добавить сотрудника</button>
    </div>}
    {view === 'people' && loaded && <div className={selected ? 'staff-layout staff-selected' : 'staff-layout'}>
      <div className="staff-list">
        {!departments.length && <p>Добавьте подразделение перед созданием сотрудника.</p>}
        <ul className="directory-list" aria-label="Сотрудники">
          {employees.filter(employee => !filter || employee.department_id === filter).map(employee =>
            <li key={employee.id}><button type="button" className="entry" aria-pressed={employee.id === selected}
              onClick={event => { listTrigger.current = event.currentTarget; setSelected(employee.id); setMessage(''); }}>
              <Avatar name={employee.display_name} />
              <span><strong>{employee.display_name}</strong><span className="meta">{employee.email}</span></span>
              <span className="directory-org"><span>{departmentName(employee.department_id)}</span>
                <span className="meta">{employee.role ? roles[employee.role] : 'Роль не назначена'}</span></span>
              <Badge tone={employee.chat_status === 'ready' ? 'success' : 'neutral'}>{chatLabels[employee.chat_status]}</Badge>
            </button></li>)}
        </ul>
      </div>

      {employeeCardOpen && <section className="panel staff-card" aria-label="Карточка сотрудника">
        <header className="staff-card-header">
          <h3 id="staff-card-title" ref={cardHeading} tabIndex={-1}>{selected === 'new' ? 'Новый сотрудник' : selectedEmployee?.display_name}</h3>
          <CloseButton label="Закрыть карточку сотрудника" onClick={() => setSelected(null)} />
        </header>
        {selectedEmployee && <dl className="staff-facts">
          {!selectedEmployee.active && <>
            <div><dt>Имя и фамилия</dt><dd>{selectedEmployee.display_name}</dd></div>
            <div><dt>Подразделение</dt><dd>{departmentName(selectedEmployee.department_id)}</dd></div>
            <div><dt>Роль</dt><dd>{selectedEmployee.role ? roles[selectedEmployee.role] : 'Не назначена'}</dd></div>
          </>}
          <div><dt>Почта</dt><dd>{selectedEmployee.email}</dd></div>
          <div><dt>Учётная запись</dt><dd>{selectedEmployee.active ? 'Активна' : 'Заблокирована'}</dd></div>
          <div><dt>Доступ к чату</dt><dd>{chatLabels[selectedEmployee.chat_status]}</dd></div>
        </dl>}
        {(selected === 'new' || selectedEmployee?.active) && <form key={selected} onSubmit={saveEmployee}>
          <label>Имя и фамилия<input name="display_name" maxLength={100} defaultValue={selectedEmployee?.display_name} required /></label>
          {selected === 'new' && <>
            <label>Тестовая почта<input type="email" name="email" autoComplete="off" maxLength={254} required /></label>
            <label>Начальный пароль<input type="password" name="password" autoComplete="new-password" minLength={12} maxLength={256} required /></label>
          </>}
          <div className="staff-field">
            <label htmlFor="staff-department">Подразделение</label>
            <select id="staff-department" name="department_id" defaultValue={selectedEmployee?.department_id ?? ''} required>
              <option disabled value="">Выберите подразделение</option>
              {departments.map(unit => <option key={unit.id} value={unit.id}>{unit.name}</option>)}
            </select>
          </div>
          <div className="staff-field">
            <label htmlFor="staff-role">Утверждённая роль</label>
            <select id="staff-role" name="role" defaultValue={selectedEmployee ? selectedEmployee.role ?? '' : 'employee'} required>
              <option disabled value="">Выберите роль</option>
              {Object.entries(roles).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select>
          </div>
          <button disabled={busy}>{selected === 'new' ? 'Создать сотрудника' : 'Сохранить сотрудника'}</button>
        </form>}
        {selectedEmployee && <div className="staff-actions">
          {selectedEmployee.active && <button type="button" className="secondary staff-block" disabled={busy}
            onClick={() => {
              if (window.confirm('Заблокировать учётную запись сотрудника?')) {
                void mutate(`/users/${selectedEmployee.id}/deactivate`, undefined, 'Учётная запись заблокирована');
              }
            }}>Заблокировать учётную запись</button>}
          {(selectedEmployee.chat_status === 'prepare_failed' || selectedEmployee.chat_status === 'revoke_failed') &&
            <button type="button" className="secondary" disabled={busy} onClick={() =>
              void mutate(`${employeePath}/${selectedEmployee.id}/retry-chat`, undefined, 'Повтор запланирован')}>
              {selectedEmployee.active ? 'Повторить подготовку' : 'Повторить отзыв'}
            </button>}
        </div>}
        {selectedEmployee?.active && <ContactScope key={selectedEmployee.id} personId={selectedEmployee.id} request={request} fail={fail} />}
      </section>}
    </div>}

    {view === 'departments' && loaded && <div className="directory-toolbar">
      <button type="button" disabled={busy} onClick={event => {
        listTrigger.current = event.currentTarget; setEditingDepartment('new');
      }}>Добавить подразделение</button>
    </div>}
    {view === 'departments' && loaded && <div className={editingDepartment ? 'staff-layout staff-selected' : 'staff-layout'}>
      <div className="staff-list">
        <div className="table-wrap">
          <table className="data-table" aria-label="Подразделения">
            <thead><tr><th scope="col">Название</th></tr></thead>
            <tbody>{departments.map(unit => <tr key={unit.id}><td><button type="button" className="entry"
              aria-pressed={unit.id === editingDepartment} onClick={event => {
                listTrigger.current = event.currentTarget; setEditingDepartment(unit.id);
              }}>{unit.name}</button></td></tr>)}</tbody>
          </table>
        </div>
      </div>
      {editingDepartment && <section className="panel staff-card">
        <header className="staff-card-header">
          <h3 ref={cardHeading} tabIndex={-1}>{selectedDepartment ? 'Переименовать подразделение' : 'Новое подразделение'}</h3>
          <CloseButton label="Закрыть карточку подразделения" onClick={() => setEditingDepartment(null)} />
        </header>
        <form key={editingDepartment} onSubmit={saveDepartment}>
          <label>Название подразделения<input name="name" defaultValue={selectedDepartment?.name} maxLength={100} required /></label>
          <div className="staff-actions">
            <button disabled={busy}>Сохранить подразделение</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setEditingDepartment(null)}>Отмена</button>
          </div>
        </form>
      </section>}
    </div>}
  </section>;
}

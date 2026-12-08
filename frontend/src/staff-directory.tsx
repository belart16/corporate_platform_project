import { useLayoutEffect, useRef, useState } from 'react';
import { ContactScope } from './contact-scope';
import { Permissions } from './permissions';
import { Avatar, CloseButton, Feedback, SearchField } from './ui';

export type DirectoryPerson = {
  id: string;
  display_name: string;
  email: string;
  department_name: string | null;
  staff_role: 'employee' | 'head' | null;
  chat_ready: boolean;
  director: boolean;
};

type Request = <T>(path: string, method?: string, data?: unknown) => Promise<T>;

export function StaffDirectory({ people, userId, canManagePermissions, openChat, request, fail }: {
  people?: DirectoryPerson[];
  userId: string;
  canManagePermissions: boolean;
  openChat: (person: DirectoryPerson) => void;
  request: Request;
  fail: (error: unknown) => void;
}) {
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>();
  const [showPermissions, setShowPermissions] = useState(false);
  const [showDelegated, setShowDelegated] = useState(false);
  const directoryHeading = useRef<HTMLHeadingElement>(null);
  const cardHeading = useRef<HTMLHeadingElement>(null);
  const listTrigger = useRef<HTMLButtonElement>(null);
  const director = people?.some(person => person.id === userId && person.director);
  const selected = people?.find(person => person.id === selectedId);
  const delegated = showDelegated && canManagePermissions && director === false;
  const meetsSearch = query.trim().toLocaleLowerCase('ru-RU');
  const visible = people?.filter(person => person.id !== userId && [person.display_name, person.email, person.department_name]
    .some(field => field?.toLocaleLowerCase('ru-RU').includes(meetsSearch))) ?? [];

  useLayoutEffect(() => {
    if (selected) cardHeading.current?.focus();
    else listTrigger.current?.focus();
  }, [selected?.id]);

  useLayoutEffect(() => {
    if (canManagePermissions || !showDelegated) return;
    setShowDelegated(false);
    directoryHeading.current?.focus();
  }, [canManagePermissions, showDelegated]);

  return <section className="staff staff-directory" aria-labelledby="directory-title">
    <h2 id="directory-title" className="sr-only" tabIndex={-1} ref={directoryHeading}>Сотрудники</h2>
    {canManagePermissions && director === false && <div className="staff-actions">
      <button type="button" className="secondary" aria-pressed={delegated}
        onClick={() => setShowDelegated(!delegated)}>Делегированные права</button>
    </div>}
    {!delegated && <div className="directory-toolbar"><SearchField label="Поиск сотрудников" value={query}
      onChange={event => setQuery(event.target.value)} /></div>}
    {delegated ? <Permissions request={request} fail={fail} /> : <div className={selected ? 'staff-layout staff-selected' : 'staff-layout'}>
      <div className="staff-list">
        {!people ? <Feedback>Загрузка сотрудников…</Feedback> : visible.length === 0 ?
          <Feedback tone="empty">{meetsSearch ? 'Сотрудники не найдены.' : 'Нет доступных сотрудников.'}</Feedback> :
          <ul className="directory-list" aria-label="Справочник сотрудников">
            {visible.map(person => <li key={person.id}>
              <button type="button" className="entry" aria-pressed={person.id === selectedId} onClick={event => {
                listTrigger.current = event.currentTarget;
                setSelectedId(person.id);
                setShowPermissions(false);
              }}>
                <Avatar name={person.display_name} />
                <span><strong>{person.display_name}</strong><span className="meta">{person.email}</span></span>
                <span className="directory-org">{person.department_name ?? 'Без подразделения'}</span>
              </button>
            </li>)}
          </ul>}
      </div>
      {selected && <section className="panel staff-card" aria-label="Карточка сотрудника">
        <header className="staff-card-header"><h3 ref={cardHeading} tabIndex={-1}>{selected.display_name}</h3>
          <CloseButton label="Закрыть карточку сотрудника" onClick={() => { setSelectedId(undefined); setShowPermissions(false); }} />
        </header>
        <dl className="staff-facts">
          <div><dt>Почта</dt><dd>{selected.email}</dd></div>
          <div><dt>Подразделение</dt><dd>{selected.department_name ?? 'Не назначено'}</dd></div>
          <div><dt>Роль</dt><dd>{selected.director ? 'Директор' : selected.staff_role === 'head' ? 'Руководитель подразделения' :
            selected.staff_role === 'employee' ? 'Сотрудник' : 'Не назначена'}</dd></div>
        </dl>
        <div className="staff-actions">
          {selected.chat_ready && <button type="button" onClick={() => openChat(selected)}>Написать</button>}
          {canManagePermissions && director && !selected.director && <button type="button" className="secondary"
            aria-expanded={showPermissions} onClick={() => setShowPermissions(value => !value)}>Права доступа</button>}
        </div>
        {canManagePermissions && director && showPermissions && <div key={selected.id}>
          <Permissions personId={selected.id} request={request} fail={fail} />
          <ContactScope personId={selected.id} request={request} fail={fail} />
        </div>}
      </section>}
    </div>}
  </section>;
}

import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { RoomAvatar, type Channel, type Contact } from './chat-list';
import type { Request } from './chat-history';
import { CloseButton, Dialog, Feedback, Icon, SearchField } from './ui';

export type RoomPerson = Contact & { chat_ready: boolean; director: boolean; direct?: boolean; inherited?: boolean };
type ManagedRoom = Channel & { created_by: string; department_id: string | null };
export type RoomManagement = { director: boolean; departments: {id: string; name: string}[];
  channels: ManagedRoom[]; groups: ManagedRoom[] };
const colors = [['blue', 'Синий'], ['teal', 'Бирюзовый'], ['violet', 'Сиреневый'], ['amber', 'Янтарный'], ['rose', 'Розовый']] as const;
type Kind = 'group' | 'channel';

async function avatarImage(file: File) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
    throw new Error('Выберите изображение JPEG, PNG или WebP до 5 МиБ.');
  }
  const image = await createImageBitmap(file).catch(() => { throw new Error('Не удалось открыть изображение.'); });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Не удалось подготовить аватар.');
    const side = Math.min(image.width, image.height);
    context.fillStyle = '#e6edf7';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 128, 128);
    for (const quality of [.84, .64, .44, .25]) {
      const avatar = canvas.toDataURL('image/jpeg', quality);
      if (avatar.length <= 21_871) return avatar;
    }
    throw new Error('Не удалось уменьшить изображение.');
  } finally { image.close(); }
}

function Appearance({name, avatar, change, error}: {name: string; avatar: string | null;
  change: (value: string | null) => void; error: (message: string) => void}) {
  const [loading, setLoading] = useState(false);
  return <div className="room-appearance">
    <RoomAvatar name={name || 'Чат'} avatar={avatar} />
    <label className="room-avatar-picker">Аватар<input type="file" accept="image/jpeg,image/png,image/webp" disabled={loading}
      onChange={event => {
        const file = event.currentTarget.files?.[0];
        if (!file) return;
        error('');
        setLoading(true);
        void avatarImage(file).then(change).catch(reason => error(reason.message)).finally(() => setLoading(false));
      }} /></label>
    <div className="room-colors" role="group" aria-label="Цвет аватара">
      {colors.map(([key, title]) => <button key={key} type="button" className="secondary" data-tint={key} aria-label={title}
        aria-pressed={avatar === key} onClick={() => change(key)} />)}
      {avatar && <button className="secondary" type="button" onClick={() => change(null)}>Сбросить</button>}
    </div>
  </div>;
}

function HistorySetting({value, change}: {value: boolean; change: (value: boolean) => void}) {
  return <label className="check"><input type="checkbox" checked={value} onChange={event => change(event.target.checked)} />
    Показывать новым участникам прежние сообщения</label>;
}

export function CreateRoom({people, management, request, close, created}: {people: RoomPerson[]; management?: RoomManagement;
  request: Request; close: () => void; created: (id: number, kind: Kind, name: string, avatar: string | null,
    firstTopic?: string, topicId?: number, arrival?: Channel['arrival']) => void}) {
  const [kind, setKind] = useState<Kind>();
  const [selecting, setSelecting] = useState(false);
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState<string | null>(null);
  const [departmentId, setDepartment] = useState('');
  const [firstTopic, setFirstTopic] = useState('');
  const [historyForNewMembers, setHistory] = useState(false);
  const [members, setMembers] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const formFocus = useRef<HTMLElement | null>(null);
  const changed = Boolean(name || avatar || departmentId || firstTopic || historyForNewMembers || members.length);
  function closeForm() {
    if (busy) return;
    if (!changed) { close(); return; }
    if (confirmClose) { keepEditing(); return; }
    formFocus.current = document.activeElement as HTMLElement | null;
    setConfirmClose(true);
  }
  function keepEditing() {
    setConfirmClose(false);
    formFocus.current?.focus({ preventScroll: true });
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!kind || busy) return;
    if (!selecting) { if (name.trim()) setSelecting(true); return; }
    setBusy(true);
    setError('');
    try {
      const data = {name: name.trim(), avatar, historyForNewMembers, memberIds: members};
      const result = await request<{id: number; topicId?: number; createdAt?: string; creator?: string}>(kind === 'group' ? '/channel-management/groups' : '/channel-management',
        'POST', kind === 'group' ? data : {...data, departmentId, firstTopic: firstTopic.trim(), topicAccess: 'independent'});
      const arrival = result.createdAt && result.creator ? { id: 'creation:' + result.id, at: result.createdAt, channelId: result.id,
        text: `${result.creator} создал(а) ${kind === 'group' ? 'группу' : 'канал'} «${data.name}»` } : undefined;
      created(result.id, kind, data.name, avatar, kind === 'channel' ? firstTopic.trim() : undefined, result.topicId, arrival);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Не удалось создать чат.'); }
    finally { setBusy(false); }
  }
  return <Dialog title={!kind ? 'Новый чат' : selecting ? 'Добавить участников' : kind === 'group' ? 'Новая группа' : 'Новый канал'}
    className={selecting ? 'room-participant-dialog' : undefined} close={closeForm} closeDisabled={busy}>
    {error && <Feedback tone="error">{error}</Feedback>}
    {confirmClose && <DiscardRoomEdits keep={keepEditing} discard={close} />}
    {!kind ? <div className="room-choices">
      <button className="secondary" type="button" onClick={() => setKind('group')}><Icon name="people" />Создать группу</button>
      {!!management?.departments.length && <button className="secondary" type="button" onClick={() => setKind('channel')}>
        <Icon name="chat" />Создать канал</button>}
    </div> : <form className="room-form" onSubmit={submit}>
      {!selecting ? <>
        <Appearance name={name} avatar={avatar} change={setAvatar} error={setError} />
        <label>{kind === 'group' ? 'Название группы' : 'Название канала'}<input value={name} onChange={event => setName(event.target.value)} required maxLength={60} /></label>
        {kind === 'channel' && <label>Подразделение<select aria-label="Подразделение" required value={departmentId} onChange={event => setDepartment(event.target.value)}>
          <option value="">Выберите подразделение</option>
          {management?.departments.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select></label>}
        {kind === 'channel' && <label>Название первой темы<input value={firstTopic} required maxLength={60}
          onChange={event => setFirstTopic(event.target.value)} /></label>}
        <HistorySetting value={historyForNewMembers} change={setHistory} />
      </> : <>
        <SearchField label="Поиск сотрудников" value={query} onChange={event => setQuery(event.target.value)} />
        <ul className="room-people pane-scroll">{people.filter(person => person.chat_ready && (management?.director || !person.director) &&
          person.display_name.toLowerCase().includes(query.trim().toLowerCase())).map(person => <li key={person.id}>
          <label className="check"><input type="checkbox" checked={members.includes(person.id)} disabled={busy}
            onChange={() => setMembers(current => current.includes(person.id) ? current.filter(id => id !== person.id) : [...current, person.id])} />
            <RoomAvatar name={person.display_name} />{person.display_name}</label>
        </li>)}</ul>
      </>}
      <div className="actions"><button className="secondary" type="button" disabled={busy} onClick={() => selecting ? setSelecting(false) : closeForm()}>
        {selecting ? 'Назад' : 'Отмена'}</button><button disabled={busy || (kind === 'channel' && !firstTopic.trim())}>{selecting ? 'Создать' : 'Далее'}</button></div>
    </form>}
  </Dialog>;
}

export function CreateTopic({ id, name, change, request, close, created }: { id: number; name: string; change: (name: string) => void;
  request: Request; close: (discard?: boolean) => void; created: (name: string, id?: number) => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { field.current?.focus(); }, []);
  return <section className="chat-topic-editor" aria-label="Новая тема" onKeyDown={event => {
    if (event.key === 'Escape' && !busy) { event.stopPropagation(); close(); }
  }}>
    <form className="room-form" onSubmit={async event => {
      event.preventDefault();
      if (busy || !name.trim()) return;
      setBusy(true);
      setError('');
      try {
        const topic = await request<{ name: string; id?: number }>(`/channels/${id}/topics`, 'POST', { name: name.trim() });
        created(topic.name, topic.id);
      }
      catch (reason) { setError(reason instanceof Error ? reason.message : 'Не удалось создать тему.'); }
      finally { setBusy(false); }
    }}>
      <label>Название темы<input ref={field} required maxLength={60} value={name} onChange={event => change(event.target.value)} /></label>
      {error && <Feedback tone="error">{error}</Feedback>}
      <div className="actions"><button className="secondary" type="button" disabled={busy} onClick={() => close(true)}>Отмена</button>
        <button disabled={busy || !name.trim()}>Создать тему</button></div>
    </form>
  </section>;
}

function DiscardRoomEdits({ keep, discard }: { keep: () => void; discard: () => void }) {
  const keepEditing = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { keepEditing.current?.focus(); }, []);
  return <div className="room-discard">
    <p role="status">Есть несохранённые изменения.</p>
    <div className="actions">
      <button ref={keepEditing} className="secondary" type="button" onClick={keep}>Продолжить редактирование</button>
      <button className="secondary danger" type="button" onClick={discard}>Отбросить и закрыть</button>
    </div>
  </div>;
}

export type RoomDraft = { name: string; avatar: string | null; history: boolean; person: string };

export function RoomDetails({room, people, userId, request, close, changed, drafts, topics, openTopic}: {room: Channel; people: RoomPerson[]; userId: string;
  request: Request; close: () => void; changed: () => void; drafts: Map<number, RoomDraft>;
  topics?: Channel[]; openTopic?: (id: number, trigger: HTMLElement) => void}) {
  const draft = drafts.get(room.id);
  const [name, setName] = useState(draft?.name ?? room.name);
  const [avatar, setAvatar] = useState(draft ? draft.avatar : room.avatar ?? null);
  const [history, setHistory] = useState(draft?.history ?? room.historyForNewMembers ?? false);
  const [members, setMembers] = useState<RoomPerson[]>();
  const [person, setPerson] = useState(draft?.person ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [confirmClose, setConfirmClose] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  useLayoutEffect(() => { title.current?.focus({ preventScroll: true }); }, []);
  const dirty = Boolean(room.canManage && (name !== room.name || avatar !== (room.avatar ?? null) ||
    history !== (room.historyForNewMembers ?? false) || person));
  useLayoutEffect(() => {
    if (dirty) drafts.set(room.id, { name, avatar, history, person });
    else drafts.delete(room.id);
  }, [dirty, drafts, room.id, name, avatar, history, person]);
  function closePanel() {
    if (busy) return;
    if (dirty) {
      setConfirmClose(current => !current);
      if (confirmClose) title.current?.focus({ preventScroll: true });
    } else close();
  }
  const prefix = '/channel-management/' + room.id;
  const membersPath = room.canManage ? prefix + '/members' : '/channels/' + room.id + '/members';
  useEffect(() => {
    let active = true;
    void request<RoomPerson[]>(membersPath).then(items => { if (active) setMembers(items); })
      .catch(reason => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [room.managed, room.canManage, membersPath, request, revision]);

  async function save(path: string, data: object, closeAfter = false) {
    setBusy(true);
    setError('');
    try {
      await request(path, 'POST', data);
      changed();
      if (closeAfter) close();
      else {setPerson(''); setRevision(value => value + 1);}
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Не удалось сохранить изменения.'); }
    finally { setBusy(false); }
  }
  const isDirector = people.some(item => item.id === userId && item.director);
  return <section className="chat-room-panel" aria-labelledby={titleId} onKeyDown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); closePanel(); }
  }}>
    <header className="chat-context-header"><h2 ref={title} id={titleId} tabIndex={-1}>{room.name}</h2>
      <CloseButton label="Закрыть" disabled={busy} onClick={closePanel} />
    </header>
    <div className="chat-room-body pane-scroll">
    {confirmClose && <DiscardRoomEdits keep={() => {
      setConfirmClose(false);
      title.current?.focus({ preventScroll: true });
    }} discard={close} />}
    {error && <Feedback tone="error">{error}</Feedback>}
    {room.canManage ? <form className="room-form" onSubmit={event => {
      event.preventDefault();
      void save(prefix + '/update', {name: name.trim(), ...(room.parentId ? {} : { avatar }), historyForNewMembers: history}, true);
    }}>
      {!room.parentId && <Appearance name={name} avatar={avatar} change={setAvatar} error={setError} />}
      <label>Название<input value={name} onChange={event => setName(event.target.value)} required maxLength={60} /></label>
      <HistorySetting value={history} change={setHistory} />
      <div className="actions"><button disabled={busy || !name.trim()}>Сохранить</button></div>
    </form> : <div className="room-summary"><RoomAvatar name={room.name} avatar={room.avatar} /></div>}
    {room.private && <p className="meta">{room.independentTopics ? 'Участники канала получают доступ ко всем его темам.'
      : 'Переписку видят приглашённые участники.'}</p>}
    {!!topics?.length && <section className="room-members"><h3>Темы канала</h3>
      <ul className="room-people pane-scroll">{topics.map(topic => <li key={topic.id}>
        <button type="button" className="secondary" disabled={busy || dirty} onClick={event => openTopic?.(topic.id, event.currentTarget)}>{topic.name}</button>
      </li>)}</ul></section>}
    {members && <section className="room-members"><h3>Участники <small>{members.length}</small></h3>
      <ul className="room-people pane-scroll">{members.map(member => <li key={member.id}>
        <span><RoomAvatar name={member.display_name} />{member.display_name}{member.inherited && <small className="meta">Через канал</small>}</span>
        {room.canManage && (!room.parentId || member.direct) && (isDirector || !member.director) && <button className="secondary" type="button" disabled={busy}
          aria-label={`Исключить ${member.display_name}`} onClick={() => void save(prefix + '/members', {userId: member.id, subscribed: false})}>Исключить</button>}
      </li>)}</ul>
      {room.canManage && <form className="room-add-member" onSubmit={event => {event.preventDefault();
        if (person) void save(prefix + '/members', {userId: person, subscribed: true}); }}>
        <label>Добавить сотрудника<select aria-label="Добавить сотрудника" value={person} onChange={event => setPerson(event.target.value)} required>
          <option value="">Выберите сотрудника</option>
          {people.filter(item => item.chat_ready && (isDirector || !item.director) &&
            !members.some(member => member.id === item.id && (!room.parentId || member.direct)))
            .map(item => <option key={item.id} value={item.id}>{item.display_name}</option>)}
        </select></label><button className="secondary" disabled={busy || !person}>Добавить участника</button>
      </form>}
    </section>}
    </div>
  </section>;
}

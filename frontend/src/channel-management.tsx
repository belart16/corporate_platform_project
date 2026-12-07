import { useCallback, useEffect, useState, type FormEvent } from 'react';

type Person = { id: string; display_name: string; chat_ready: boolean; director: boolean };
type Member = Pick<Person, 'id' | 'display_name'> & { director: boolean };
type Catalog = { director: boolean; departments: { id: string; name: string }[];
  channels: { id: number; name: string; department_id: string }[] };
type Request = <T>(path: string, method?: string, data?: unknown) => Promise<T>;
const endpoint = '/channel-management';

export function ChannelManagement({ people, request, fail }: { people: Person[]; request: Request; fail: (error: unknown) => void }) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState<number>();
  const [members, setMembers] = useState<Member[]>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const reload = useCallback(async () => setCatalog(await request<Catalog>(endpoint)), [request]);

  useEffect(() => { void reload().catch(fail); }, [reload, fail]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    void request<Member[]>(`${endpoint}/${selected}/members`).then(items => { if (active) setMembers(items); })
      .catch(error => { if (active) fail(error); });
    return () => { active = false; };
  }, [selected, request, fail]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    setBusy(true);
    setNotice('');
    try {
      const { id } = await request<{ id: number }>(endpoint, 'POST', Object.fromEntries(new FormData(form)));
      await reload();
      setMembers(undefined);
      setSelected(id);
      form.reset();
      setNotice('Закрытый канал создан. Вы уже в списке участников.');
    } catch (error) { fail(error); }
    finally { setBusy(false); }
  }

  async function changeMember(userId: string, subscribed: boolean) {
    if (busy || !selected || !userId) return;
    setBusy(true);
    setNotice('');
    const path = `${endpoint}/${selected}/members`;
    try {
      await request(path, 'POST', { userId, subscribed });
      setMembers(await request<Member[]>(path));
      setNotice(subscribed ? 'Участник добавлен.' : 'Участник исключён.');
    } catch (error) { fail(error); }
    finally { setBusy(false); }
  }

  if (!catalog?.departments.length) return null;
  const available = people.filter(person => person.chat_ready && (catalog.director || !person.director) &&
    !members?.some(member => member.id === person.id));
  return <details className="panel channel-management" onToggle={event => {
    if (event.currentTarget.open) void reload().catch(fail);
  }}>
    <summary>Управление каналами</summary>
    <form onSubmit={create}>
      <label htmlFor="channel-department">Подразделение</label>
      <select id="channel-department" name="departmentId" required disabled={busy}>
        <option value="">Выберите подразделение</option>
        {catalog.departments.map(department => <option value={department.id} key={department.id}>{department.name}</option>)}
      </select>
      <label>Название канала<input name="name" maxLength={60} required disabled={busy} /></label>
      <button disabled={busy}>Создать закрытый канал</button>
    </form>
    {catalog.channels.length > 0 && <div className="chat-choice">
      <label htmlFor="managed-channel">Канал для управления</label>
      <select id="managed-channel" value={selected ?? ''} disabled={busy} onChange={event => {
        setMembers(undefined); setSelected(Number(event.target.value) || undefined); setNotice('');
      }}>
        <option value="">Выберите канал</option>
        {catalog.channels.map(channel => <option key={channel.id} value={channel.id}>{channel.name}</option>)}
      </select>
    </div>}
    {members && <>
      <h3>Участники канала</h3>
      {members.length ? <ul className="entries">{members.map(member => <li className="permission-record" key={member.id}>
        <span>{member.display_name}</span>
        {(catalog.director || !member.director) && <button className="secondary" type="button" disabled={busy}
          aria-label={`Исключить ${member.display_name}`} onClick={() => void changeMember(member.id, false)}>Исключить</button>}
      </li>)}</ul> : <p>Участников пока нет.</p>}
      {available.length > 0 && <form onSubmit={event => {
        event.preventDefault(); void changeMember(String(new FormData(event.currentTarget).get('member')), true);
      }}>
        <label htmlFor="channel-member">Добавить сотрудника</label>
        <select id="channel-member" name="member" required disabled={busy}>
          <option value="">Выберите сотрудника</option>
          {available.map(person => <option value={person.id} key={person.id}>{person.display_name}</option>)}
        </select>
        <button disabled={busy}>Добавить участника</button>
      </form>}
    </>}
    <p role="status">{notice}</p>
  </details>;
}

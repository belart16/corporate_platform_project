import { useEffect, useState } from 'react';
import { Feedback } from './ui';

type Department = { id: string; name: string; visible: boolean };
type Request = <T>(path: string, method?: string, data?: unknown) => Promise<T>;

export function ContactScope({ personId, request, fail }: {
  personId: string; request: Request; fail: (error: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const [departments, setDepartments] = useState<Department[]>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const path = '/contact-scope/' + personId;

  useEffect(() => {
    if (!open) return;
    let active = true;
    void request<Department[]>(path).then(value => { if (active) setDepartments(value); })
      .catch(error => { if (active) fail(error); });
    return () => { active = false; };
  }, [open, path, request, fail]);

  async function change(departmentId: string, visible: boolean) {
    setBusy(true);
    setMessage('');
    try {
      await request(path, 'POST', { departmentId, visible });
      setDepartments(current => current?.map(department => department.id === departmentId ? { ...department, visible } : department));
      setMessage('Видимость справочника обновлена.');
    } catch (error) { fail(error); }
    finally { setBusy(false); }
  }

  return <details className="contact-scope" onToggle={event => {
    setOpen(event.currentTarget.open);
    setDepartments(undefined);
    setMessage('');
  }}>
    <summary>Видимость справочника</summary>
    {open && (departments ? departments.length ? <fieldset disabled={busy}>
      <legend>Дополнительные подразделения</legend>
      {departments.map(department => <label key={department.id} className="check">
        <input type="checkbox" checked={department.visible} onChange={event => void change(department.id, event.currentTarget.checked)} />
        {department.name}
      </label>)}
    </fieldset> : <Feedback tone="empty">Нет дополнительных подразделений.</Feedback> : <Feedback>Загрузка подразделений…</Feedback>)}
    {open && message && <Feedback>{message}</Feedback>}
  </details>;
}

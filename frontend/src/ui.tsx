import { useLayoutEffect, useRef, type ComponentProps, type ReactNode } from 'react';

const icons = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  chat: 'M5.2 16.4A8 8 0 1 1 8 19l-4 1 1.2-3.6ZM8.5 10h7m-7 3.5h5',
  mail: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm0 1 8 6 8-6',
  tasks: 'M9 5H5v15h14V5h-4M9 4h6v4H9zM8 14l2 2 5-5',
  person: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2m12-13a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  people: 'M16 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m13-7a4 4 0 0 1 5 4v3M13 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm4-3a3 3 0 0 1 0 6',
  settings: 'm10 3-.8 2.4-2 .9-2.3-.9-2 3.4 1.8 1.8v2.8l-1.8 1.8 2 3.4 2.3-.9 2 .9L10 21h4l.8-2.4 2-.9 2.3.9 2-3.4-1.8-1.8v-2.8l1.8-1.8-2-3.4-2.3.9-2-.9L14 3h-4Zm5 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  shield: 'M12 3 4 6v5c0 5 3 8 8 10 5-2 8-5 8-10V6l-8-3Zm-3 9 2 2 4-4',
  bell: 'M18 9a6 6 0 0 0-12 0c0 7-2 7-2 9h16c0-2-2-2-2-9Zm-8 12h4',
  exit: 'M10 4H4v16h6m-1-8h11m-4-4 4 4-4 4',
  close: 'm6 6 12 12M18 6 6 18',
  clip: 'M8 13.5 15 6.5a2.1 2.1 0 0 1 3 3l-8 8a3.5 3.5 0 0 1-5-5l8-8',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6',
  back: 'm11 5-7 7 7 7m-7-7h16',
  chevron: 'm9 6 6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  send: 'm3 11 17-7-6 16-3.5-6.5L3 11Zm7.5 2.5L20 4',
  search: 'M15 15l4.5 4.5M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z',
  smile: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM8 14a4.5 4.5 0 0 0 8 0M9 10h.01M15 10h.01',
  pin: 'm15 4 5 5-4 3v3l-2 2-3-3-5 5m5-5-3-3 2-2h3l2-5Z',
  star: 'm12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3Z',
  lock: 'M6 10h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Zm2 0V7a4 4 0 0 1 8 0v3m-4 4v2',
  more: 'M5 12h.1m6.9 0h.1m6.9 0h.1',
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

export function SearchField({ label, submit, ...input }: Omit<ComponentProps<'input'>, 'type' | 'aria-label'> & {
  label: string; submit?: { disabled: boolean };
}) {
  return <div className="fjord-search">
    <input {...input} type="search" aria-label={label} placeholder={input.placeholder ?? label} />
    {submit ? <button className="secondary icon-button search-submit" type="submit" disabled={submit.disabled}
      aria-label="Найти"><Icon name="search" /></button> : <Icon name="search" />}
  </div>;
}

export function CloseButton({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return <button className="secondary icon-button quiet-action" type="button" aria-label={label} title={label}
    disabled={disabled} onClick={onClick}><Icon name="close" /></button>;
}

export function BrandMark() {
  return <span className="brand-mark" aria-hidden="true"><svg viewBox="0 0 28 28" width="25" height="25" fill="currentColor">
    <path d="M5 8h7v7H5zM15 16h8v7h-8zM5 18h7v5H5z" />
    <path className="brand-accent" d="M15 5h8v8h-8z" />
  </svg></span>;
}

export function Avatar({ name }: { name: string }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0] ?? '').join('').toLocaleUpperCase('ru-RU');
  return <span className="avatar" aria-hidden="true">{initials}</span>;
}

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'info' | 'success' }) {
  return <span className={`badge badge--${tone}`}>{children}</span>;
}

export function Feedback({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'error' | 'empty' }) {
  return <p className={`feedback feedback--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>{children}</p>;
}

export function Dialog({ id, title, children, close, closeDisabled, drawer = false, className = '' }: {
  id?: string; title: string; children: ReactNode; close: () => void; closeDisabled?: boolean; drawer?: boolean; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);

  return <dialog id={id} ref={ref} className={`dialog${drawer ? ' drawer' : ''}${className ? ' ' + className : ''}`} aria-label={title} onCancel={event => {
    event.preventDefault();
    if (!closeDisabled) close();
  }} onClick={drawer ? event => {
    if (closeDisabled || event.target !== event.currentTarget) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top ||
      event.clientY > bounds.bottom) close();
  } : undefined}>
    <header className="dialog-header"><h2>{title}</h2>
      <CloseButton label="Закрыть" onClick={close} disabled={closeDisabled} />
    </header>
    {children}
  </dialog>;
}

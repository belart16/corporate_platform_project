import { useLayoutEffect, useRef, type ReactNode } from 'react';

const icons = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  chat: 'M5.2 16.4A8 8 0 1 1 8 19l-4 1 1.2-3.6ZM8.5 10h7m-7 3.5h5',
  mail: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm0 1 8 6 8-6',
  tasks: 'M9 5H5v15h14V5h-4M9 4h6v4H9zM8 14l2 2 5-5',
  people: 'M16 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m13-7a4 4 0 0 1 5 4v3M13 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm4-3a3 3 0 0 1 0 6',
  shield: 'M12 3 4 6v5c0 5 3 8 8 10 5-2 8-5 8-10V6l-8-3Zm-3 9 2 2 4-4',
  bell: 'M18 9a6 6 0 0 0-12 0c0 7-2 7-2 9h16c0-2-2-2-2-9Zm-8 12h4',
  exit: 'M10 4H4v16h6m-1-8h11m-4-4 4 4-4 4',
  close: 'm6 6 12 12M18 6 6 18',
  clip: 'M8 13.5 15 6.5a2.1 2.1 0 0 1 3 3l-8 8a3.5 3.5 0 0 1-5-5l8-8',
  back: 'm11 5-7 7 7 7m-7-7h16',
  chevron: 'm9 6 6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  send: 'm3 11 17-7-6 16-3.5-6.5L3 11Zm7.5 2.5L20 4',
  search: 'M15 15l4.5 4.5M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z',
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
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

export function Dialog({ title, children, close, drawer = false }: {
  title: string; children: ReactNode; close: () => void; drawer?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);

  return <dialog ref={ref} className={drawer ? 'dialog drawer' : 'dialog'} aria-label={title} onCancel={event => {
    event.preventDefault();
    close();
  }}>
    <header className="dialog-header"><h2>{title}</h2>
      <button className="secondary icon-button" type="button" aria-label="Закрыть" onClick={close}><Icon name="close" /></button>
    </header>
    {children}
  </dialog>;
}

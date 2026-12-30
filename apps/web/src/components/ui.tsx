'use client';

import { useId, type ComponentProps, type ReactNode } from 'react';

const TONES = {
  primary: 'bg-marca text-white hover:bg-marca-fuerte',
  plain: 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
  danger: 'bg-red-700 text-white hover:bg-red-800',
};

export function Button({ tone = 'primary', className = '', ...props }: ComponentProps<'button'> & { tone?: keyof typeof TONES }) {
  return (
    <button
      type="button"
      className={`rounded-md px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 ${TONES[tone]} ${className}`}
      {...props}
    />
  );
}

const FIELD = 'mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-base sm:text-sm';

function Labelled({ label, hint, children }: { label: string; hint?: string | undefined; children: (id: string, hintId: string | undefined) => ReactNode }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="text-sm font-medium text-slate-700">
        {label}
      </label>
      {children(id, hint ? `${id}-h` : undefined)}
      {hint && (
        <p id={`${id}-h`} className="mt-1 text-xs text-slate-600">
          {hint}
        </p>
      )}
    </div>
  );
}

type Labels = { label: string; hint?: string };
export function Input({ label, hint, ...props }: ComponentProps<'input'> & Labels) {
  return (
    <Labelled label={label} hint={hint}>
      {(id, h) => <input id={id} aria-describedby={h} className={FIELD} {...props} />}
    </Labelled>
  );
}
export function Textarea({ label, hint, ...props }: ComponentProps<'textarea'> & Labels) {
  return (
    <Labelled label={label} hint={hint}>
      {(id, h) => <textarea id={id} aria-describedby={h} rows={4} className={FIELD} {...props} />}
    </Labelled>
  );
}
export function Select({ label, hint, ...props }: ComponentProps<'select'> & Labels) {
  return (
    <Labelled label={label} hint={hint}>
      {(id, h) => <select id={id} aria-describedby={h} className={FIELD} {...props} />}
    </Labelled>
  );
}

export function Failure({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-800">
      {children}
    </p>
  );
}

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-5">
      {title && <h2 className="mb-4 text-base font-semibold">{title}</h2>}
      {children}
    </section>
  );
}

export function Centered({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-6 p-6">
      <div>
        <p className="text-sm font-medium text-marca">Nexus Business AI</p>
        <h1 className="mt-1 text-2xl font-semibold">{title}</h1>
      </div>
      {children}
    </main>
  );
}

const DATE = new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short' });
export const when = (iso: string) => DATE.format(new Date(iso));

'use client';

import type { Task } from '@nexus/contracts';
import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Failure, Input, Select, when } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';
import { localTime, useCrm, useTeam } from '@/lib/crm';
import { useUser } from '@/lib/user';
import { notify } from '../atencion/avisos';

/** Las tareas vencidas avisan desde cualquier pantalla hasta que se hacen o se aplazan. */
export function OverdueBanner() {
  const { data } = useCrm<Task[]>('/tasks?show=alerts', 30_000);
  const known = useRef<Set<string>>(undefined);
  useEffect(() => {
    if (!data) return;
    const fresh = known.current && data.filter((t) => !known.current!.has(t.id));
    if (fresh?.length) notify(fresh.map((t) => ({ title: 'Tarea vencida', body: t.title, tag: t.id })));
    known.current = new Set(data.map((t) => t.id));
  }, [data]);
  if (!data?.length) return null;
  return (
    <div role="status" className="flex flex-wrap gap-x-3 bg-amber-100 px-6 py-2 text-sm text-amber-950">
      <span className="min-w-0 truncate">
        <strong>{data.length === 1 ? 'Tienes una tarea vencida' : `Tienes ${data.length} tareas vencidas`}:</strong> {data[0]!.title}
      </span>
      <Link href="/crm/tareas" className="font-medium underline">
        Ver tareas
      </Link>
    </div>
  );
}

export function TaskItem({ task: t, onChange }: { task: Task; onChange: () => void }) {
  const { busy, error, run } = useAction();
  const [editing, setEditing] = useState(false);
  const patch = (body: object) =>
    run(async () => {
      await api('PATCH', `/tasks/${t.id}`, body);
      onChange();
    });
  return (
    <li className="space-y-2 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className={`font-medium break-words ${t.doneAt ? 'text-slate-500 line-through' : ''}`}>{t.title}</p>
          <p className="text-slate-600">
            <span className={t.overdue ? 'font-medium text-red-800' : ''}>
              {t.doneAt ? `Hecha el ${when(t.doneAt)}` : `${t.overdue ? 'Vencida: ' : ''}${when(t.dueAt)}`}
            </span>{' '}
            · {t.assignedTo.name}
            {t.contact && ` · ${t.contact.name}`}
            {t.opportunity && (
              <>
                {' · '}
                <Link href={`/crm?o=${t.opportunity.id}`} className="text-marca underline">
                  {t.opportunity.title}
                </Link>
              </>
            )}
          </p>
        </div>
        {!t.doneAt && (
          <Button tone="plain" disabled={busy} aria-expanded={editing} aria-label={`Cambiar ${t.title}`} onClick={() => setEditing(!editing)}>
            Cambiar
          </Button>
        )}
        <Button
          tone={t.doneAt ? 'plain' : 'primary'}
          disabled={busy}
          aria-label={`${t.doneAt ? 'Volver a abrir' : 'Marcar como hecha'} ${t.title}`}
          onClick={() => void patch({ done: !t.doneAt })}
        >
          {t.doneAt ? 'Volver a abrir' : 'Hecha'}
        </Button>
      </div>
      {editing && <TaskForm task={t} busy={busy} onSubmit={(body) => void patch(body).then((ok) => ok && setEditing(false))} />}
      <Failure>{error}</Failure>
    </li>
  );
}

export function NewTask({ link, onDone }: { link?: { opportunityId?: string; contactId?: string }; onDone: () => void }) {
  const { busy, error, run } = useAction();
  const [turn, setTurn] = useState(0);
  return (
    <>
      <TaskForm
        key={turn}
        busy={busy}
        onSubmit={(body) =>
          void run(async () => {
            await api('POST', '/tasks', { ...body, ...link });
            setTurn(turn + 1);
            onDone();
          })
        }
      />
      <Failure>{error}</Failure>
    </>
  );
}

function TaskForm({ task: t, busy, onSubmit }: { task?: Task; busy: boolean; onSubmit: (body: object) => void }) {
  const user = useUser();
  const team = useTeam();
  const [due] = useState(() => localTime(t?.dueAt ?? new Date(Date.now() + 86_400_000).toISOString()));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    onSubmit({ title: field(form, 'title'), dueAt: new Date(field(form, 'due')).toISOString(), assignedTo: field(form, 'who') });
  }
  return (
    <form onSubmit={submit} className="grid items-end gap-3 sm:grid-cols-[1fr_auto_auto_auto]">
      <Input label="Tarea" name="title" maxLength={200} required defaultValue={t?.title} />
      <Input label="Para cuándo" name="due" type="datetime-local" required defaultValue={due} />
      {team ? (
        <Select label="Responsable" name="who" defaultValue={t?.assignedTo.id ?? user.id}>
          {team.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      ) : (
        <span />
      )}
      <Button type="submit" disabled={busy || !team}>
        {t ? 'Guardar' : 'Añadir'}
      </Button>
    </form>
  );
}

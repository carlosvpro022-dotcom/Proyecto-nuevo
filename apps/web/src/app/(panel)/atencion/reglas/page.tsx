'use client';

import { MESSENGER_MAX_TEXT, type DraftRule } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { Sections } from '@/components/atencion/secciones';
import { Button, Card, Failure, Input, Select, Textarea } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { toClock, toMinutes } from '@/lib/format';

const KINDS: Record<DraftRule['kind'], { label: string; help: string }> = {
  keyword: { label: 'Palabra clave', help: 'Cuando el mensaje contiene la palabra indicada. Como mucho, una vez cada 5 minutos por contacto.' },
  welcome: { label: 'Bienvenida', help: 'Con el primer mensaje de un contacto nuevo. Una sola vez.' },
  away: { label: 'Fuera de horario', help: 'Cuando escriben dentro del tramo indicado. Como mucho, una vez por hora y contacto.' },
};

export default function RulesPage() {
  const { data, error, reload } = useResource<DraftRule[]>('/rules');
  const [editing, setEditing] = useState<DraftRule | 'new'>();
  const action = useAction();
  const done = () => {
    setEditing(undefined);
    void reload();
  };
  const act = (work: () => Promise<unknown>) => void action.run(async () => (await work(), await reload()));
  return (
    <div className="space-y-6">
      <Sections />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Reglas de borradores</h1>
        {!editing && <Button onClick={() => setEditing('new')}>Nueva regla</Button>}
      </div>
      <p className="rounded-md bg-blue-50 px-3 py-2 text-sm text-blue-900">
        Una regla no envía nada: deja preparado un borrador en la conversación y una persona decide. Si coinciden varias, va primero la palabra
        clave, luego la bienvenida y luego el horario.
      </p>
      {editing && <RuleForm key={editing === 'new' ? 'new' : editing.id} rule={editing === 'new' ? undefined : editing} onDone={done} />}
      <Failure>{error ?? action.error}</Failure>
      {data?.length === 0 && !editing && <p className="text-sm text-slate-600">No hay reglas.</p>}
      {data?.map((r) => (
        <article key={r.id} aria-label={r.name} className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 className="font-medium">
            {r.name} {!r.enabled && <span className="text-sm font-normal text-slate-600">(desactivada)</span>}
          </h2>
          <p className="text-xs text-slate-600">
            {KINDS[r.kind].label}
            {r.keyword && ` «${r.keyword}»`}
            {r.activeFrom !== null && ` · de ${toClock(r.activeFrom)} a ${toClock(r.activeTo)}`} · prioridad {r.priority}
          </p>
          <p className="mt-2 text-sm whitespace-pre-wrap">{r.replyText}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button tone="plain" onClick={() => setEditing(r)}>
              Editar
            </Button>
            <Button tone="plain" disabled={action.busy} onClick={() => act(() => api('PUT', `/rules/${r.id}`, { ...r, enabled: !r.enabled }))}>
              {r.enabled ? 'Desactivar' : 'Activar'}
            </Button>
            <Button
              tone="plain"
              disabled={action.busy}
              onClick={() => confirm(`¿Borrar la regla ${r.name}?`) && act(() => api('DELETE', `/rules/${r.id}`))}
            >
              Borrar
            </Button>
          </div>
        </article>
      ))}
    </div>
  );
}

function RuleForm({ rule: r, onDone }: { rule: DraftRule | undefined; onDone: () => void }) {
  const [kind, setKind] = useState<DraftRule['kind']>(r?.kind ?? 'keyword');
  const { busy, error, run } = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    void run(async () => {
      await api(r ? 'PUT' : 'POST', r ? `/rules/${r.id}` : '/rules', {
        name: field(f, 'name'),
        kind,
        enabled: r?.enabled ?? true,
        keyword: kind === 'keyword' ? field(f, 'keyword') : null,
        matchType: field(f, 'matchType') || 'contains',
        replyText: field(f, 'replyText'),
        activeFrom: toMinutes(field(f, 'from')),
        activeTo: toMinutes(field(f, 'to')),
        priority: Number(field(f, 'priority')),
      });
      onDone();
    });
  }
  return (
    <Card title={r ? 'Editar regla' : 'Nueva regla'}>
      <form onSubmit={submit} className="space-y-4">
        <Input label="Nombre de la regla" name="name" defaultValue={r?.name} maxLength={80} required />
        <Select label="Cuándo actúa" hint={KINDS[kind].help} value={kind} onChange={(e) => setKind(e.target.value as DraftRule['kind'])}>
          {Object.entries(KINDS).map(([key, k]) => (
            <option key={key} value={key}>
              {k.label}
            </option>
          ))}
        </Select>
        {kind === 'keyword' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Input label="Palabra clave" name="keyword" defaultValue={r?.keyword ?? ''} maxLength={120} required />
            <Select label="Coincidencia" name="matchType" defaultValue={r?.matchType}>
              <option value="contains">El mensaje la contiene</option>
              <option value="equals">El mensaje es exactamente eso</option>
              <option value="starts_with">El mensaje empieza así</option>
            </Select>
          </div>
        )}
        <div className="grid gap-4 sm:grid-cols-3">
          <Input label="Desde" name="from" type="time" defaultValue={toClock(r?.activeFrom ?? null)} required={kind === 'away'} />
          <Input label="Hasta" name="to" type="time" defaultValue={toClock(r?.activeTo ?? null)} required={kind === 'away'} />
          <Input label="Prioridad" name="priority" type="number" min={0} max={100} defaultValue={r?.priority ?? 0} required />
        </div>
        <Textarea label="Texto del borrador" name="replyText" defaultValue={r?.replyText} maxLength={MESSENGER_MAX_TEXT} required />
        <Failure>{error}</Failure>
        <div className="flex gap-2">
          <Button type="submit" disabled={busy}>
            Guardar regla
          </Button>
          <Button tone="plain" onClick={onDone}>
            Cancelar
          </Button>
        </div>
      </form>
    </Card>
  );
}

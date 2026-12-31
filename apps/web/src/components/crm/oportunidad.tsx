'use client';

import { moneyText, parseMoney, SOURCES, type Opportunity, type OpportunityDetail, type Stage, type Task } from '@nexus/contracts';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { Button, ChannelChip, Dialog, Failure, Input, Select, Textarea, when } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';
import { amountText, useCrm, useCurrency, useTeam } from '@/lib/crm';
import { NewTask, TaskItem } from './tareas';
import { SaleForm } from './venta';

export const STATE_NAMES = { open: 'Abierta', won: 'Ganada', lost: 'Perdida' };

/** Las oportunidades abiertas de un contacto y el botón que crea una con lo que ya se sabe. */
export function OpportunityLinks({ from, contactId }: { from: { conversationId: string } | { contactId: string }; contactId: string }) {
  const { data, reload } = useCrm<Opportunity[]>(`/opportunities?state=open&contactId=${contactId}`);
  const { busy, error, run } = useAction();
  return (
    <>
      {data?.map((o) => (
        <Link key={o.id} href={`/crm?o=${o.id}`} className="font-medium text-marca underline">
          Oportunidad: {o.stage.name}
        </Link>
      ))}
      <button
        type="button"
        disabled={busy || !data}
        className="text-marca underline"
        onClick={() =>
          void run(async () => {
            await api('POST', '/opportunities', from);
            await reload();
          })
        }
      >
        {data?.length ? 'Crear otra oportunidad' : 'Crear oportunidad'}
      </button>
      <Failure>{error}</Failure>
    </>
  );
}

export function OpportunityDialog({ id, stages, onClose }: { id: string; stages: Stage[]; onClose: () => void }) {
  const { data: o, error: loadError, reload } = useCrm<OpportunityDetail>(`/opportunities/${id}`);
  const tasks = useCrm<Task[]>(`/tasks?opportunityId=${id}`);
  const [closing, setClosing] = useState<'sale' | 'lose'>();
  const { busy, error, run } = useAction();
  const act = (action: string, body?: object) =>
    run(async () => {
      await api('POST', `/opportunities/${id}/${action}`, body);
      setClosing(undefined);
      await reload();
    });

  return (
    <Dialog title={o?.title ?? 'Oportunidad'} onClose={onClose}>
      {!o ? (
        loadError ? <Failure>{loadError}</Failure> : <p role="status">Cargando…</p>
      ) : (
        <div className="space-y-6">
          <p className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
            {o.channel && <ChannelChip channel={o.channel} />}
            {o.contact.name} · {STATE_NAMES[o.state]}
            {o.conversationId && (
              <Link href={`/atencion?c=${o.conversationId}`} className="text-marca underline">
                Ver conversación
              </Link>
            )}
          </p>
          {o.lostReason && <p className="text-sm">Motivo: {o.lostReason}</p>}

          {o.state === 'open' && !closing && (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setClosing('sale')}>Registrar venta</Button>
              <Button tone="plain" onClick={() => setClosing('lose')}>
                Marcar como perdida
              </Button>
            </div>
          )}
          {o.state === 'lost' && (
            <Button tone="plain" disabled={busy} onClick={() => void act('reopen')}>
              Volver a abrir
            </Button>
          )}
          {closing === 'lose' && (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void act('lose', { reason: field(new FormData(e.currentTarget), 'reason') });
              }}
            >
              <Input label="¿Por qué se perdió?" name="reason" maxLength={500} required autoFocus />
              <Button type="submit" disabled={busy}>
                Marcar como perdida
              </Button>
            </form>
          )}
          {closing === 'sale' && (
            <SaleForm
              link={{ opportunityId: id }}
              source={o.source}
              sellerId={o.owner?.id}
              onDone={() => {
                setClosing(undefined);
                void reload();
              }}
            />
          )}
          {closing && (
            <button type="button" className="text-sm text-marca underline" onClick={() => setClosing(undefined)}>
              Cancelar
            </button>
          )}
          <Failure>{error}</Failure>

          {!closing && <Edit key={o.state} opportunity={o} stages={stages} onChange={() => void reload()} />}

          <section aria-label="Tareas" className="space-y-3">
            <h3 className="font-semibold">Tareas</h3>
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 empty:hidden">
              {tasks.data?.map((t) => (
                <TaskItem key={t.id} task={{ ...t, contact: null, opportunity: null }} onChange={() => void tasks.reload()} />
              ))}
            </ul>
            {o.state === 'open' && <NewTask link={{ opportunityId: id }} onDone={() => void tasks.reload()} />}
          </section>

          <section aria-label="Historial">
            <h3 className="mb-2 font-semibold">Historial</h3>
            <ol className="space-y-1 text-sm text-slate-700">
              {o.history.map((h, i) => (
                <li key={i}>
                  {when(h.at)} · {h.state === 'open' ? h.stage : STATE_NAMES[h.state]} · {h.byName}
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
    </Dialog>
  );
}

function Edit({ opportunity: now, stages, onChange }: { opportunity: Opportunity; stages: Stage[]; onChange: () => void }) {
  // Lo que había al abrir: solo se envía lo que cambia esta persona.
  const [o, setBase] = useState(now);
  const team = useTeam();
  const currency = useCurrency();
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  if (!team || currency === undefined) return <p role="status">Cargando…</p>;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaved(false);
    void run(async () => {
      const amount = field(form, 'value');
      const valueMinor = amount && currency ? parseMoney(amount, currency) : null;
      if (amount && valueMinor === null) throw new Error(currency ? 'No entiendo el valor. Escribe solo la cifra, p. ej. 1.500.000' : 'Falta la moneda del negocio, en Configuración');
      const next = {
        title: field(form, 'title'), valueMinor, source: field(form, 'source'), ownerId: field(form, 'owner') || null, notes: field(form, 'notes') || null,
        ...(o.state === 'open' ? { stageId: field(form, 'stage') } : {}),
      };
      const before: Record<string, unknown> = { title: o.title, valueMinor: o.valueMinor, source: o.source, ownerId: o.owner?.id ?? null, notes: o.notes, stageId: o.stage.id };
      const body = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== before[key]));
      if (Object.keys(body).length) setBase(await api<Opportunity>('PATCH', `/opportunities/${o.id}`, body));
      setSaved(true);
      onChange();
    });
  }
  const people = o.owner && !team.some((p) => p.id === o.owner!.id) ? [o.owner, ...team] : team;
  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <Input label="Título" name="title" defaultValue={o.title} maxLength={160} required />
      </div>
      {o.state === 'open' && (
        <Select label="Etapa" name="stage" defaultValue={o.stage.id}>
          {stages.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      )}
      <Input
        label={`Valor estimado${currency ? ` (${currency})` : ''}`}
        name="value"
        inputMode="decimal"
        defaultValue={o.currency ? amountText(o.valueMinor, o.currency) : ''}
        hint={o.valueMinor !== null && o.currency ? moneyText(o.valueMinor, o.currency) : 'Lo que esperas vender.'}
      />
      <Select label="Origen" name="source" defaultValue={o.source}>
        {Object.entries(SOURCES).map(([key, label]) => (
          <option key={key} value={key}>
            {label}
          </option>
        ))}
      </Select>
      <Select label="Responsable" name="owner" defaultValue={o.owner?.id ?? ''}>
        <option value="">Nadie</option>
        {people.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </Select>
      <div className="sm:col-span-2">
        <Textarea label="Notas" name="notes" defaultValue={o.notes ?? ''} maxLength={4000} rows={3} />
      </div>
      <div className="sm:col-span-2">
        <Button type="submit" disabled={busy}>
          Guardar
        </Button>
        {saved && !busy && <span role="status" className="ml-3 text-sm text-green-800">Guardado</span>}
        <Failure>{error}</Failure>
      </div>
    </form>
  );
}

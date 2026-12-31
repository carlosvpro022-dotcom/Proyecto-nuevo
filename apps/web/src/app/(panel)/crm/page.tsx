'use client';

import { moneyText, type Opportunity, type Stage } from '@nexus/contracts';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { OpportunityDialog, STATE_NAMES } from '@/components/crm/oportunidad';
import { Sections } from '@/components/secciones';
import { ChannelChip, Failure, Select, when } from '@/components/ui';
import { api, useAction } from '@/lib/api';
import { useCrm } from '@/lib/crm';

export default function PipelinePage() {
  return (
    <Suspense>
      <Pipeline />
    </Suspense>
  );
}

function Pipeline() {
  const router = useRouter();
  const open = useSearchParams().get('o');
  const [state, setState] = useState<Opportunity['state']>('open');
  const [mine, setMine] = useState(false);
  const stages = useCrm<Stage[]>('/pipeline');
  const { data, error, reload } = useCrm<Opportunity[]>(`/opportunities?state=${state}&mine=${mine}`);
  const { busy, error: moveError, run } = useAction();
  const show = (id: string) => router.push(`/crm?o=${id}`, { scroll: false });
  const move = (o: Opportunity, stageId: string) =>
    void run(async () => {
      await api('PATCH', `/opportunities/${o.id}`, { stageId });
      await reload();
    });

  return (
    <div className="space-y-6">
      <Sections area="CRM y ventas" />
      <h1 className="text-2xl font-semibold">Embudo</h1>
      <div className="flex flex-wrap items-end gap-4">
        <Select label="Ver" value={state} onChange={(e) => setState(e.target.value as Opportunity['state'])}>
          <option value="open">Abiertas</option>
          <option value="won">Ganadas</option>
          <option value="lost">Perdidas</option>
        </Select>
        <label className="flex items-center gap-2 pb-2 text-sm">
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
          Solo las mías
        </label>
      </div>
      <Failure>{error ?? stages.error ?? moveError}</Failure>
      {(!data || !stages.data) && !error && <p role="status">Cargando…</p>}
      {data?.length === 0 && (
        <p className="text-sm text-slate-600">
          No hay oportunidades que mostrar.{state === 'open' && ' Se crean desde una conversación, con «Crear oportunidad».'}
        </p>
      )}
      {data && stages.data && state === 'open' && data.length > 0 && (
        <div className="flex gap-3 overflow-x-auto pb-3" tabIndex={0} role="group" aria-label="Etapas">
          {stages.data.map((s) => {
            const list = data.filter((o) => o.stage.id === s.id);
            return (
              <section key={s.id} aria-label={s.name} className="w-64 shrink-0 space-y-2 rounded-lg bg-slate-100 p-3">
                <h2 className="flex justify-between gap-2 text-sm font-semibold">
                  <span className="truncate">{s.name}</span>
                  <span className="font-normal text-slate-600">{list.length}</span>
                </h2>
                <p className="text-xs text-slate-600">{totalOf(list)}</p>
                {list.map((o) => (
                  <article key={o.id} className="space-y-2 rounded-md border border-slate-200 bg-white p-3 text-sm">
                    <Summary opportunity={o} onOpen={() => show(o.id)} />
                    <select
                      aria-label={`Etapa de ${o.title}`}
                      value={o.stage.id}
                      disabled={busy}
                      onChange={(e) => move(o, e.target.value)}
                      className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-xs"
                    >
                      {stages.data!.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                    </select>
                  </article>
                ))}
              </section>
            );
          })}
        </div>
      )}
      {data && state !== 'open' && (
        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white empty:hidden">
          {data.map((o) => (
            <li key={o.id} className="space-y-1 p-3 text-sm">
              <Summary opportunity={o} onOpen={() => show(o.id)} />
              <p className="text-xs text-slate-600">
                {STATE_NAMES[o.state]} el {when(o.since)}
                {o.lostReason && ` · ${o.lostReason}`}
              </p>
            </li>
          ))}
        </ul>
      )}
      {open && stages.data && <OpportunityDialog key={open} id={open} stages={stages.data} onClose={() => (router.push('/crm', { scroll: false }), void reload())} />}
    </div>
  );
}

/** Por separado cada moneda: no se suman pesos con dólares. */
function totalOf(list: Opportunity[]): string {
  const totals = new Map<string, number>();
  for (const o of list) if (o.currency && o.valueMinor !== null) totals.set(o.currency, (totals.get(o.currency) ?? 0) + o.valueMinor);
  return [...totals].map(([currency, minor]) => moneyText(minor, currency)).join(' + ') || 'Sin valor estimado';
}

function Summary({ opportunity: o, onOpen }: { opportunity: Opportunity; onOpen: () => void }) {
  return (
    <>
      <button type="button" onClick={onOpen} className="block max-w-full truncate text-left font-medium text-marca underline">
        {o.title}
      </button>
      <p className="flex flex-wrap items-center gap-1 text-xs text-slate-600">
        {o.channel && <ChannelChip channel={o.channel} />}
        {o.title !== o.contact.name && <span>{o.contact.name} ·</span>}
        <span>{o.owner?.name ?? 'Sin responsable'}</span>
        {o.openTasks > 0 && <span>· {o.openTasks === 1 ? '1 tarea' : `${o.openTasks} tareas`}</span>}
      </p>
      {o.valueMinor !== null && o.currency && <p>{moneyText(o.valueMinor, o.currency)}</p>}
    </>
  );
}

'use client';

import { STRATEGY_FIELDS, type Research, type Strategy, type StrategyInput } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { AiMark } from '@/components/ia/fuentes';
import { AskAi, doneRun, Sources, useMarketingAi } from '@/components/marketing/ia';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, Textarea, when } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';
import { useMarketing } from '@/lib/marketing';

const KEYS = Object.keys(STRATEGY_FIELDS) as Array<keyof typeof STRATEGY_FIELDS>;

export default function StrategyPage() {
  const { data, error, reload } = useMarketing<Strategy[]>('/marketing/strategies');
  const [adding, setAdding] = useState(false);
  const saved = () => (setAdding(false), void reload());
  return (
    <div className="space-y-6">
      <Sections area="Marketing y publicidad" />
      <h1 className="text-2xl font-semibold">Estrategia</h1>
      <ResearchCard onSaved={saved} />
      <Failure>{error}</Failure>
      <section aria-label="Estrategias" className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-semibold">Estrategias ({data?.length ?? 0})</h2>
          {!adding && <Button tone="plain" onClick={() => setAdding(true)}>Escribir una</Button>}
        </div>
        {adding && <Card title="Estrategia nueva"><StrategyForm onDone={saved} onCancel={() => setAdding(false)} /></Card>}
        {data?.length === 0 && !adding && <p className="text-sm text-slate-600">Todavía no hay ninguna. Sirve para que los anuncios y las campañas persigan lo mismo.</p>}
        {data?.map((s) => <StrategyItem key={s.id} strategy={s} onChange={saved} />)}
      </section>
    </div>
  );
}

function ResearchCard({ onSaved }: { onSaved: () => void }) {
  const ai = useMarketingAi('investigar');
  const [web, setWeb] = useState(true);
  const [used, setUsed] = useState<string>();
  const run = doneRun(ai.run);
  const r = run?.result as Research | undefined;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void ai.ask({ task: 'investigar', goal: field(new FormData(event.currentTarget), 'goal'), web });
  }
  return (
    <Card title="Investigar con la IA">
      <form onSubmit={submit} className="space-y-3">
        <Textarea label="¿Qué quieres conseguir?" name="goal" rows={2} minLength={5} maxLength={1000} required placeholder="Más solicitudes de crédito en enero" />
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={web} onChange={(e) => setWeb(e.target.checked)} />
          <span>
            Buscar también en la web
            <span className="block text-xs text-slate-600">Cuesta más. El texto de arriba sale a la búsqueda: no escribas datos de clientes.</span>
          </span>
        </label>
        <AskAi ai={ai} label="Investigar" submit />
      </form>
      {r && run && (
        <div className="mt-5 space-y-4 border-t border-slate-200 pt-4 text-sm">
          <p className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <AiMark /> {when(run.at)} · {run.input.task === 'investigar' && `«${run.input.goal}»`}
          </p>
          <div>
            <h3 className="font-medium">Lo que encontró</h3>
            {r.findings.length === 0 && <p>Nada que se pueda respaldar con una fuente.</p>}
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {r.findings.map((f, i) => <li key={i}>{f.text} <span className="text-slate-600">[{f.source}]</span></li>)}
            </ul>
          </div>
          <Sources sources={run.sources} />
          {r.warnings.length > 0 && (
            <ul className="list-disc rounded bg-orange-100 py-2 pr-2 pl-6 text-xs text-orange-950">{r.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
          )}
          {r.missing.length > 0 && <p><strong>Convendría saber:</strong> {r.missing.join(' · ')}</p>}
          {used === run.id ? (
            <p role="status" className="text-green-800">La estrategia está guardada más abajo.</p>
          ) : (
            <details>
              <summary className="cursor-pointer font-medium">Estrategia que propone: {r.strategy.name}</summary>
              <div className="mt-3">
                <StrategyForm key={run.id} initial={{ name: r.strategy.name, body: r.strategy }} runId={run.id} onDone={() => (setUsed(run.id), onSaved())} />
              </div>
            </details>
          )}
        </div>
      )}
    </Card>
  );
}

function StrategyForm({ id, initial, runId, onDone, onCancel }: { id?: string; initial?: Pick<StrategyInput, 'name' | 'body'>; runId?: string; onDone: () => void; onCancel?: () => void }) {
  const { busy, error, run } = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const body = Object.fromEntries(KEYS.map((k) => [k, field(form, k)]));
      await api(id ? 'PUT' : 'POST', `/marketing/strategies${id ? `/${id}` : ''}`, { name: field(form, 'name'), body, ...(runId ? { runId } : {}) });
      onDone();
    });
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      <Input label="Nombre" name="name" maxLength={120} required defaultValue={initial?.name} />
      {KEYS.map((k) => <Textarea key={k} label={STRATEGY_FIELDS[k]} name={k} rows={2} maxLength={2000} required={k === 'goal'} defaultValue={initial?.body[k]} />)}
      <Failure>{error}</Failure>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>Guardar estrategia</Button>
        {onCancel && <Button tone="plain" onClick={onCancel}>Cancelar</Button>}
      </div>
    </form>
  );
}

function StrategyItem({ strategy: s, onChange }: { strategy: Strategy; onChange: () => void }) {
  const [editing, setEditing] = useState(false);
  return (
    <article aria-label={s.name} className="space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-medium">{s.name}</h3>
        <p className="text-xs text-slate-600">Versión {s.version} · {s.updatedByName}, {when(s.updatedAt)}</p>
      </div>
      {editing ? (
        <StrategyForm id={s.id} initial={s} onCancel={() => setEditing(false)} onDone={() => (setEditing(false), onChange())} />
      ) : (
        <>
          <dl className="space-y-1.5">
            {KEYS.filter((k) => s.body[k]).map((k) => (
              <div key={k} className="grid gap-x-3 sm:grid-cols-[11rem_1fr]">
                <dt className="text-slate-600">{STRATEGY_FIELDS[k]}</dt>
                <dd className="break-words whitespace-pre-wrap">{s.body[k]}</dd>
              </div>
            ))}
          </dl>
          <Sources sources={s.sources} />
          <Button tone="plain" onClick={() => setEditing(true)}>Cambiar</Button>
        </>
      )}
    </article>
  );
}

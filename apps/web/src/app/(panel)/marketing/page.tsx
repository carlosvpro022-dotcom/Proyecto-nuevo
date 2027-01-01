'use client';

import { moneyText, parseMoney, type MarketingOverview, type Recommendation } from '@nexus/contracts';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { AiMark } from '@/components/ia/fuentes';
import { AskAi, useMarketingAi } from '@/components/marketing/ia';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, when } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';
import { amountText } from '@/lib/crm';
import { useAdAccount, useMarketing } from '@/lib/marketing';
import { useUser } from '@/lib/user';

export default function MarketingPage() {
  const { data, error, reload } = useAdAccount();
  return (
    <div className="space-y-6">
      <Sections area="Marketing y publicidad" />
      <h1 className="text-2xl font-semibold">Marketing y publicidad</h1>
      <p className="max-w-prose text-sm text-slate-700">
        Aquí se prepara todo, pero ninguna campaña se crea, se activa, se pausa ni cambia de presupuesto sin que el propietario lo apruebe. Solo se anuncia en Facebook.
      </p>
      <Failure>{error}</Failure>
      {data && (
        <>
          <Account overview={data} onChange={() => void reload()} />
          <Limits overview={data} onChange={() => void reload()} />
        </>
      )}
      <Recommendations />
    </div>
  );
}

function Account({ overview: o, onChange }: { overview: MarketingOverview; onChange: () => void }) {
  const { busy, error, run } = useAction();
  const c = o.connection;
  return (
    <Card title="Cuenta publicitaria">
      {!c && <p className="text-sm">El proceso que habla con Meta todavía no ha informado.</p>}
      {c && !c.connected && <p className="text-sm">Sin conectar. Se puede preparar la estrategia, los públicos y los anuncios, pero no proponer campañas.</p>}
      {c?.connected && (
        <p className="text-sm">
          <strong>{c.name ?? '—'}</strong> · {c.currency} · hora de {c.timeZone} · página: {c.pageName ?? 'sin conectar'}
        </p>
      )}
      {c?.connected && c.active === false && <Failure>Meta tiene la cuenta inactiva: no publicará anuncios hasta que se resuelva allí.</Failure>}
      {c?.error && <Failure>La última lectura falló: {c.error}. Lo que ves es lo último que se leyó.</Failure>}
      {o.outside.length > 0 && (
        <div className="mt-3 rounded-md bg-amber-50 p-3 text-sm text-amber-950">
          <p className="font-medium">Hay campañas creadas fuera de Nexus. Se mide su gasto, pero no se controlan desde aquí:</p>
          <ul className="list-disc pl-5">
            {o.outside.map((x) => (
              <li key={x.id}>
                {x.name} ({x.status === 'ACTIVE' ? 'activa' : 'parada'})
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button tone="plain" disabled={busy} onClick={() => void run(async () => void (await api('POST', '/whatsapp/sync'), onChange()))}>
          Actualizar ahora
        </Button>
        <span className="text-xs text-slate-600">{o.syncedAt ? `Última lectura: ${when(o.syncedAt)}` : 'Sin lecturas'}</span>
      </div>
      <Failure>{error}</Failure>
    </Card>
  );
}

const CAPS = [
  ['campaignMinor', 'Por campaña', 'Lo máximo que puede gastar una campaña en total.'],
  ['monthlyMinor', 'Por mes', 'Entre todas las campañas.'],
  ['dailyMinor', 'Por día', 'De media. Meta reparte el total y un día puede gastar más; nunca más que el total.'],
] as const;

function Limits({ overview: o, onChange }: { overview: MarketingOverview; onChange: () => void }) {
  const owner = useUser().role === 'propietario';
  const [editing, setEditing] = useState(false);
  const { busy, error, run } = useAction();
  const currency = o.connection?.currency ?? o.caps.currency;
  const unset = o.caps.campaignMinor === null;
  const text = (minor: number | null) => (minor !== null && o.caps.currency ? moneyText(minor, o.caps.currency) : 'sin fijar');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const values = CAPS.map(([key, label]) => {
        const minor = parseMoney(field(form, key), currency!);
        if (!minor) throw new Error(`Revisa el tope «${label.toLowerCase()}»`);
        return [key, minor] as const;
      });
      await api('PUT', '/marketing/caps', Object.fromEntries(values));
      setEditing(false);
      onChange();
    });
  }
  return (
    <Card title="Topes de gasto">
      {unset && (
        <p className="mb-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-950">
          Todavía no hay topes. Hasta que el propietario los fije no se puede crear ni activar ninguna campaña.
        </p>
      )}
      {editing && currency ? (
        <form onSubmit={submit} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            {CAPS.map(([key, label, hint]) => (
              <Input key={key} name={key} label={`${label} (${currency})`} hint={hint} inputMode="decimal" required defaultValue={o.caps.currency === currency ? amountText(o.caps[key], currency) : ''} />
            ))}
          </div>
          <p className="text-xs text-slate-600">Bajar un tope no para lo que ya está activo: impide crear, activar o ampliar.</p>
          <Failure>{error}</Failure>
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>Guardar los topes</Button>
            <Button tone="plain" onClick={() => setEditing(false)}>Cancelar</Button>
          </div>
        </form>
      ) : (
        <>
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            {CAPS.map(([key, label]) => (
              <div key={key}>
                <dt className="text-slate-600">{label}</dt>
                <dd className="text-lg font-semibold">{text(o.caps[key])}</dd>
              </div>
            ))}
          </dl>
          {currency && (
            <p className="mt-4 text-sm">
              Este mes se han gastado <strong>{moneyText(o.month.spentMinor, currency)}</strong> y, con lo que ya está en marcha, se puede llegar a{' '}
              <strong>{moneyText(o.month.committedMinor, currency)}</strong>. El ritmo de hoy es de {moneyText(o.today.paceMinor, currency)}.
            </p>
          )}
          {owner && currency && (
            <Button tone="plain" className="mt-4" onClick={() => setEditing(true)}>
              {unset ? 'Fijar los topes' : 'Cambiar los topes'}
            </Button>
          )}
          {!owner && <p className="mt-3 text-xs text-slate-600">Los fija el propietario.</p>}
        </>
      )}
    </Card>
  );
}

function Recommendations() {
  const { data, error, reload } = useMarketing<Recommendation[]>('/marketing/recommendations');
  const ai = useMarketingAi('recomendar');
  const open = data?.filter((r) => r.state === 'open') ?? [];
  const last = ai.run?.state === 'done' ? (ai.run.result as { count: number }) : null;
  return (
    <section aria-label="Recomendaciones" className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2 className="font-semibold">Recomendaciones ({open.length})</h2>
        <AskAi ai={ai} label="Pedir recomendaciones a la IA" input={{ task: 'recomendar' }} />
      </div>
      <Failure>{error}</Failure>
      {last?.count === 0 && !ai.working && <p className="text-sm text-slate-600">La última vez, la IA no encontró cambios que pudiera justificar con los datos.</p>}
      {open.length === 0 && <p className="text-sm text-slate-600">Nada que recomendar. Ninguna recomendación se aplica sola.</p>}
      {open.map((r) => (
        <Suggestion key={r.id} item={r} onChange={() => void reload()} />
      ))}
    </section>
  );
}

function Suggestion({ item: r, onChange }: { item: Recommendation; onChange: () => void }) {
  const { busy, error, run } = useAction();
  const act = (what: string) => void run(async () => void (await api('POST', `/marketing/recommendations/${r.id}/${what}`), onChange()));
  return (
    <article aria-label={r.title} className="space-y-2 rounded-lg border border-slate-200 bg-white p-4 text-sm">
      <h3 className="flex flex-wrap items-center gap-2 font-medium">
        {r.origin === 'ai' && <AiMark />} {r.title}
      </h3>
      <p className="text-xs text-slate-600">
        {r.campaignName && `${r.campaignName} · `}
        {r.origin === 'rule' ? 'Aviso automático' : 'Inteligencia artificial'} · {when(r.createdAt)}
      </p>
      <dl className="space-y-1">
        <div><dt className="inline font-medium">Datos: </dt><dd className="inline">{r.data.join(' · ')}</dd></div>
        <div><dt className="inline font-medium">Motivo: </dt><dd className="inline">{r.reason}</dd></div>
        <div><dt className="inline font-medium">Efecto esperado: </dt><dd className="inline">{r.effect}</dd></div>
        {r.budgetMinor !== null && r.currency && <div><dt className="inline font-medium">Presupuesto nuevo: </dt><dd className="inline">{moneyText(r.budgetMinor, r.currency)}</dd></div>}
      </dl>
      <Failure>{error}</Failure>
      <div className="flex flex-wrap items-center gap-2">
        {r.action !== 'revisar' && (
          <Button disabled={busy} onClick={() => act('prepare')}>
            {r.action === 'pausar' ? 'Proponer la pausa' : 'Proponer el cambio'}
          </Button>
        )}
        <Button tone="plain" disabled={busy} onClick={() => act('dismiss')}>Descartar</Button>
        {r.action !== 'revisar' && <span className="text-xs text-slate-600">Irá a <Link href="/aprobaciones" className="text-marca underline">Aprobaciones</Link>.</span>}
      </div>
    </article>
  );
}

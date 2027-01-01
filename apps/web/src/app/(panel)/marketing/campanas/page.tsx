'use client';

import {
  AD_REVIEWS, CAMPAIGN_STATES, DESTINATIONS, DRIFT_FIELDS, financialObstacle, moneyText, parseMoney, PLACEMENTS,
  type Audience, type Campaign, type CampaignAction, type CampaignState, type Creative, type Placement, type Strategy,
} from '@nexus/contracts';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { AdPreview } from '@/components/marketing/anuncio';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, Select, when } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';
import { amountText, localTime } from '@/lib/crm';
import { useAdAccount, useMarketing, whenIn } from '@/lib/marketing';
import { useUser } from '@/lib/user';

const STYLES: Record<CampaignState, string> = {
  draft: 'bg-slate-100 text-slate-700', proposed: 'bg-amber-100 text-amber-900', paused: 'bg-blue-100 text-blue-900', active: 'bg-green-100 text-green-900', gone: 'bg-slate-100 text-slate-700',
};
const DAY = 86_400_000;

export default function CampaignsPage() {
  const { data, error, reload } = useMarketing<Campaign[]>('/marketing/campaigns');
  const account = useAdAccount().data?.connection;
  const [editing, setEditing] = useState<string>();
  const done = () => (setEditing(undefined), void reload());
  const ready = account?.connected && account.currency;
  return (
    <div className="space-y-6">
      <Sections area="Marketing y publicidad" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Campañas</h1>
        {!editing && ready && <Button onClick={() => setEditing('new')}>Campaña nueva</Button>}
      </div>
      <p className="max-w-prose text-sm text-slate-700">
        Crear una campaña en Meta y activarla son dos aprobaciones distintas. Se crea siempre en pausa. La parada de emergencia no pausa lo que ya está activo en Meta.
      </p>
      <Failure>{error}</Failure>
      {account && !ready && <p className="text-sm">Hace falta conectar la cuenta publicitaria para preparar campañas.</p>}
      {editing === 'new' && ready && <Card title="Campaña nueva"><CampaignForm currency={account.currency!} onDone={done} onCancel={() => setEditing(undefined)} /></Card>}
      {data?.length === 0 && !editing && <p className="text-sm text-slate-600">Todavía no hay ninguna.</p>}
      {data?.map((c) =>
        editing === c.id ? (
          <Card key={c.id} title={`Cambiar «${c.name}»`}><CampaignForm campaign={c} currency={c.currency} onDone={done} onCancel={() => setEditing(undefined)} /></Card>
        ) : (
          <CampaignItem key={c.id} campaign={c} page={account?.pageName ?? null} timeZone={account?.timeZone ?? 'UTC'} onEdit={() => setEditing(c.id)} onChange={reload} />
        ),
      )}
    </div>
  );
}

function CampaignItem({ campaign: c, page, timeZone, onEdit, onChange }: { campaign: Campaign; page: string | null; timeZone: string; onEdit: () => void; onChange: () => Promise<void> }) {
  const owner = useUser().role === 'propietario';
  const { busy, error, run } = useAction();
  const [changing, setChanging] = useState(false);
  const act = (work: () => Promise<unknown>) =>
    run(async () => {
      await work();
      await onChange();
    });
  const propose = (action: CampaignAction) => act(() => api('POST', `/marketing/campaigns/${c.id}/actions`, action));
  const free = c.open.length === 0;
  const running = c.state === 'active' || c.drift.some((d) => d.field === 'status');
  return (
    <article aria-label={c.name} className="space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="text-base font-medium">{c.name}</h2>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STYLES[c.state]}`}>{CAMPAIGN_STATES[c.state]}</span>
      </div>
      <p>
        Hasta <strong>{moneyText(c.budgetMinor, c.currency)}</strong> en total, del {whenIn(c.startsAt, timeZone)} al {whenIn(c.endsAt, timeZone)}
      </p>
      <p className="text-slate-600">
        {c.audienceName} · {c.placements.map((p) => PLACEMENTS[p]).join(', ')} · {DESTINATIONS[c.destination]}
        {c.strategyName && ` · Estrategia: ${c.strategyName}`}
      </p>
      {c.lastError && <Failure>El último intento no salió: {c.lastError}</Failure>}
      {c.drift.length > 0 && (
        <div role="alert" className="space-y-2 rounded-md border border-orange-300 bg-orange-50 p-3 text-orange-950">
          <p className="font-medium">En Meta no está como se aprobó</p>
          <ul className="list-disc pl-5">
            {c.drift.map((d) => <li key={d.field}>{DRIFT_FIELDS[d.field]}: aquí {d.expected}; en Meta, {d.found}</li>)}
          </ul>
          <p className="text-xs">Mientras siga así no se puede activar ni cambiar desde aquí.</p>
          {owner && c.state !== 'gone' && free && <Button tone="plain" disabled={busy} onClick={() => void act(() => api('POST', `/marketing/campaigns/${c.id}/accept`))}>Dar por bueno lo que hay en Meta</Button>}
        </div>
      )}
      <details>
        <summary className="cursor-pointer">Anuncios ({c.ads.length})</summary>
        <div className="mt-3 flex flex-wrap gap-4">
          {c.ads.map((a) => (
            <div key={a.adId}>
              <AdPreview ad={a} page={page} destination={c.destination} />
              {a.review && <p className={`mt-1 text-xs ${a.review === 'DISAPPROVED' ? 'font-medium text-red-800' : 'text-slate-600'}`}>{AD_REVIEWS[a.review] ?? a.review}</p>}
            </div>
          ))}
        </div>
      </details>
      <Failure>{error}</Failure>
      {!free && <p>Hay una propuesta por decidir. <Link href="/aprobaciones" className="text-marca underline">Ver en Aprobaciones</Link></p>}
      {changing && (
        <BudgetForm campaign={c} busy={busy} onCancel={() => setChanging(false)} onSend={async (a) => void ((await propose(a)) && setChanging(false))} />
      )}
      {free && !changing && (
        <div className="flex flex-wrap gap-2">
          {c.state === 'draft' && (
            <>
              <Button disabled={busy} onClick={() => void propose({ action: 'crear' })}>Proponer crearla en pausa</Button>
              <Button tone="plain" disabled={busy} onClick={onEdit}>Cambiar</Button>
              <Button tone="plain" disabled={busy} onClick={() => void act(() => api('DELETE', `/marketing/campaigns/${c.id}`))}>Borrar borrador</Button>
            </>
          )}
          {c.state === 'paused' && c.isLinked && !c.drift.length && <Button disabled={busy} onClick={() => void propose({ action: 'activar' })}>Proponer activarla</Button>}
          {running && c.state !== 'gone' && <Button disabled={busy} onClick={() => void propose({ action: 'pausar' })}>Proponer pausarla</Button>}
          {(c.state === 'paused' || c.state === 'active') && c.isLinked && !c.drift.length && <Button tone="plain" disabled={busy} onClick={() => setChanging(true)}>Cambiar presupuesto o fin</Button>}
        </div>
      )}
      {(c.state === 'paused' || c.state === 'active') && !c.isLinked && <p className="text-xs text-slate-600">Esperando a que Meta confirme todas las piezas. Si no llega en unos minutos, revísala en Meta.</p>}
      {c.observedAt && <p className="text-xs text-slate-600">Leído de Meta: {when(c.observedAt)}</p>}
    </article>
  );
}

const money = (text: string, currency: string) => {
  const minor = parseMoney(text, currency);
  if (!minor) throw new Error('Revisa el presupuesto');
  return minor;
};

function BudgetForm({ campaign: c, busy, onSend, onCancel }: { campaign: Campaign; busy: boolean; onSend: (a: CampaignAction) => Promise<void>; onCancel: () => void }) {
  const [error, setError] = useState<string>();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      void onSend({ action: 'presupuesto', budgetMinor: money(field(form, 'budget'), c.currency), endsAt: new Date(field(form, 'ends')).toISOString() });
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <form onSubmit={submit} className="space-y-3 rounded-md bg-slate-50 p-3">
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={`Presupuesto total (${c.currency})`} name="budget" inputMode="decimal" required defaultValue={amountText(c.budgetMinor, c.currency)} hint="Es el total, contando lo ya gastado." />
        <Input label="Termina" name="ends" type="datetime-local" required defaultValue={localTime(c.endsAt)} hint="Hora de este dispositivo." />
      </div>
      <Failure>{error}</Failure>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>Proponer el cambio</Button>
        <Button tone="plain" onClick={onCancel}>Cancelar</Button>
      </div>
    </form>
  );
}

function CampaignForm({ campaign: c, currency, onDone, onCancel }: { campaign?: Campaign; currency: string; onDone: () => void; onCancel: () => void }) {
  const audiences = useMarketing<Audience[]>('/marketing/audiences').data?.filter((a) => a.isActive);
  const creatives = useMarketing<Creative[]>('/marketing/creatives').data?.filter((x) => x.isActive);
  const strategies = useMarketing<Strategy[]>('/marketing/strategies').data;
  const [start] = useState(() => Date.now() + DAY);
  const [financial, setFinancial] = useState(c?.isFinancial ?? true);
  const [placements, setPlacements] = useState<Placement[]>(c?.placements ?? ['feed']);
  const [ads, setAds] = useState<string[]>(c?.ads.map((a) => a.creativeId) ?? []);
  const { busy, error, run } = useAction();
  const toggle = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      if (!ads.length) throw new Error('Elige al menos un anuncio');
      await api(c ? 'PUT' : 'POST', `/marketing/campaigns${c ? `/${c.id}` : ''}`, {
        name: field(form, 'name'), strategyId: field(form, 'strategyId') || null, audienceId: field(form, 'audienceId'), creativeIds: ads, destination: field(form, 'destination'),
        isFinancial: financial, placements, budgetMinor: money(field(form, 'budget'), currency), startsAt: new Date(field(form, 'starts')).toISOString(), endsAt: new Date(field(form, 'ends')).toISOString(),
      });
      onDone();
    });
  }
  if (!audiences || !creatives || !strategies) return <p role="status">Cargando…</p>;
  if (!audiences.length || !creatives.length) {
    return (
      <p className="text-sm">
        Antes hacen falta al menos un <Link href="/marketing/publicos" className="text-marca underline">público</Link> y un <Link href="/marketing/anuncios" className="text-marca underline">anuncio</Link>.
      </p>
    );
  }
  return (
    <form onSubmit={submit} className="space-y-4">
      <Input label="Nombre de la campaña" name="name" maxLength={120} required defaultValue={c?.name} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label="Estrategia (opcional)" name="strategyId" defaultValue={c?.strategyId ?? ''}>
          <option value="">Ninguna</option>
          {strategies.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>
        <Select label="Al tocar el anuncio" name="destination" defaultValue={c?.destination}>
          {Object.entries(DESTINATIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" className="mt-1" checked={financial} onChange={(e) => setFinancial(e.target.checked)} />
        <span>
          Anuncia productos o servicios financieros
          <span className="block text-xs text-slate-600">Créditos, financiación, seguros o inversión. Meta obliga a declararlo y rechaza o bloquea a quien no lo hace.</span>
        </span>
      </label>
      <Select label="Público" name="audienceId" required defaultValue={c?.audienceId}>
        {audiences.map((a) => <option key={a.id} value={a.id} disabled={financial && financialObstacle(a.targeting) !== null}>{a.name}{financial && financialObstacle(a.targeting) ? ' (no sirve para productos financieros)' : ''}</option>)}
      </Select>
      <fieldset>
        <legend className="text-sm font-medium text-slate-700">Anuncios (de uno a cinco)</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {creatives.map((x) => (
            <label key={x.id} className="flex items-center gap-3 rounded-md border border-slate-300 p-2 text-sm">
              <input type="checkbox" checked={ads.includes(x.id)} disabled={!ads.includes(x.id) && ads.length >= 5} onChange={() => setAds(toggle(ads, x.id))} />
              {/* eslint-disable-next-line @next/next/no-img-element -- la sirve nuestra API, con sesión */}
              <img src={`/api/files/${x.fileId}`} alt="" className="size-12 rounded object-cover" />
              <span className="min-w-0"><span className="block font-medium break-words">{x.name}</span><span className="block text-xs break-words text-slate-600">{x.headline}</span></span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="text-sm font-medium text-slate-700">Dónde se muestra, siempre dentro de Facebook</legend>
        <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
          {(Object.entries(PLACEMENTS) as Array<[Placement, string]>).map(([k, v]) => (
            <label key={k} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={placements.includes(k)} disabled={k === 'feed'} onChange={() => setPlacements(toggle(placements, k))} /> {v}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-3">
        <Input label={`Presupuesto total (${currency})`} name="budget" inputMode="decimal" required defaultValue={c ? amountText(c.budgetMinor, currency) : ''} hint="Lo máximo que puede gastar." />
        <Input label="Empieza" name="starts" type="datetime-local" required defaultValue={localTime(c?.startsAt ?? new Date(start).toISOString())} hint="Hora de este dispositivo." />
        <Input label="Termina" name="ends" type="datetime-local" required defaultValue={localTime(c?.endsAt ?? new Date(start + 7 * DAY).toISOString())} hint="Al menos 24 horas después." />
      </div>
      <Failure>{error}</Failure>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>Guardar borrador</Button>
        <Button tone="plain" onClick={onCancel}>Cancelar</Button>
      </div>
    </form>
  );
}

'use client';

import { moneyText, SOURCES, type Sale } from '@nexus/contracts';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { Sections } from '@/components/secciones';
import { Button, ChannelChip, Failure, Input, when } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';
import { useCrm } from '@/lib/crm';
import { useUser } from '@/lib/user';

export default function SalesPage() {
  return (
    <Suspense>
      <Sales />
    </Suspense>
  );
}

function Sales() {
  const agent = useUser().role === 'asesor';
  const router = useRouter();
  const asked = useSearchParams();
  const [from, to] = [asked.get('desde') ?? '', asked.get('hasta') ?? ''];
  const filtered = from !== '' && to !== '';
  const { data, error, reload } = useCrm<Sale[]>(filtered ? `/sales?from=${from}&to=${to}` : '/sales');
  // Con una sola fecha, el periodo es ese día hasta que se elija la otra.
  const show = (a: string, b: string) => router.replace(a || b ? `/crm/ventas?desde=${a || b}&hasta=${b || a}` : '/crm/ventas', { scroll: false });
  const valid = data?.filter((s) => !s.cancelled) ?? [];
  const totals = [...new Set(valid.map((s) => s.currency))].sort().map((c) => moneyText(valid.filter((s) => s.currency === c).reduce((n, s) => n + s.totalMinor, 0), c));
  return (
    <div className="space-y-6">
      <Sections area="CRM y ventas" />
      <h1 className="text-2xl font-semibold">Ventas</h1>
      <Failure>{error}</Failure>
      <div className="flex flex-wrap items-end gap-4">
        <Input label="Desde" type="date" value={from} max={to} onChange={(e) => show(e.target.value, to)} />
        <Input label="Hasta" type="date" value={to} min={from} onChange={(e) => show(from, e.target.value)} />
        {filtered && <Button tone="plain" onClick={() => show('', '')}>Quitar fechas</Button>}
      </div>
      {filtered && data && (
        <p className="text-sm">
          <strong>{valid.length === 1 ? '1 venta' : `${valid.length} ventas`}</strong>
          {totals.length > 0 && <>, por <strong>{totals.join(' y ')}</strong></>}. Las anuladas no suman.
        </p>
      )}
      {!filtered && data && data.length >= 300 && <p className="text-sm text-slate-600">Se ven las 300 últimas. Para ver otras, elige fechas.</p>}
      {data?.length === 0 && filtered && <p className="text-sm text-slate-600">No hay ventas en esas fechas.</p>}
      {data?.length === 0 && !filtered && <p className="text-sm text-slate-600">Aún no hay ventas. Se registran desde una oportunidad o desde la ficha de un contacto.</p>}
      <ul className="space-y-3">
        {data?.map((s) => (
          <SaleItem key={s.id} sale={s} canCancel={!agent && !s.cancelled} onChange={() => void reload()} />
        ))}
      </ul>
    </div>
  );
}

function SaleItem({ sale: s, canCancel, onChange }: { sale: Sale; canCancel: boolean; onChange: () => void }) {
  const [asking, setAsking] = useState(false);
  const { busy, error, run } = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = field(new FormData(event.currentTarget), 'reason');
    void run(async () => {
      await api('POST', `/sales/${s.id}/cancel`, { reason });
      onChange();
    });
  }
  return (
    <li className="space-y-2 rounded-lg border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium">{s.contact.name}</p>
        <p className={`text-base font-semibold ${s.cancelled ? 'text-slate-500 line-through' : ''}`}>{moneyText(s.totalMinor, s.currency)}</p>
      </div>
      <ul className="text-slate-700">
        {s.items.map((i, n) => (
          <li key={n}>
            {i.quantity} × {i.name}, a {moneyText(i.unitPriceMinor, s.currency)}
          </li>
        ))}
      </ul>
      <p className="flex flex-wrap items-center gap-x-2 text-slate-600">
        {s.channel && <ChannelChip channel={s.channel} />}
        <span>
          {when(s.soldAt)} · {s.seller.name} · Origen: {SOURCES[s.source]}
        </span>
      </p>
      {s.cancelled && (
        <p className="text-red-800">
          Anulada por {s.cancelled.byName} el {when(s.cancelled.at)}: {s.cancelled.reason}
        </p>
      )}
      {canCancel && !asking && (
        <button type="button" className="text-marca underline" onClick={() => setAsking(true)}>
          Anular
        </button>
      )}
      {canCancel && asking && (
        <form onSubmit={submit} className="space-y-2">
          <Input label="¿Por qué se anula?" name="reason" maxLength={500} required autoFocus hint="No se borra: queda anulada y su oportunidad vuelve a estar abierta." />
          <Button type="submit" tone="danger" disabled={busy}>
            Anular la venta
          </Button>{' '}
          <Button tone="plain" onClick={() => setAsking(false)}>
            Dejarla como está
          </Button>
        </form>
      )}
      <Failure>{error}</Failure>
    </li>
  );
}

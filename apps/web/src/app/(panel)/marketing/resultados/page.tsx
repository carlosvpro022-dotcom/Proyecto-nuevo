'use client';

import { ATTRIBUTION_DAYS, moneyText, type ResultRow, type Results } from '@nexus/contracts';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { Sections } from '@/components/secciones';
import { Card, Failure, Input, when } from '@/components/ui';
import { dayIn, useAdAccount, useMarketing } from '@/lib/marketing';

const NUMBER = new Intl.NumberFormat('es');

export default function ResultsPage() {
  const { data: account, error } = useAdAccount();
  return (
    <div className="space-y-6">
      <Sections area="Marketing y publicidad" />
      <h1 className="text-2xl font-semibold">Resultados</h1>
      <Failure>{error}</Failure>
      <Suspense>{account && <Report timeZone={account.connection?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} />}</Suspense>
    </div>
  );
}

function Report({ timeZone }: { timeZone: string }) {
  // Las fechas pueden venir del panel general.
  const asked = useSearchParams();
  const [range, setRange] = useState(() => ({ from: asked.get('desde') ?? dayIn(timeZone, 29), to: asked.get('hasta') ?? dayIn(timeZone) }));
  const { data: r, error } = useMarketing<Results>(`/marketing/results?from=${range.from}&to=${range.to}`);
  const spend = (minor: number) => (r?.currency ? moneyText(minor, r.currency) : '—');
  const sold = (minor: number) => (r?.salesCurrency ? moneyText(minor, r.salesCurrency) : '—');
  const columns: Array<[string, (x: ResultRow) => string]> = [
    ['Gasto', (x) => spend(x.spendMinor)],
    ['Impresiones', (x) => NUMBER.format(x.impressions)],
    ['Clics', (x) => NUMBER.format(x.clicks)],
    ['Escribieron', (x) => NUMBER.format(x.arrivals)],
    ['Conversaciones según Meta', (x) => NUMBER.format(x.metaConversations)],
    ['Ventas', (x) => NUMBER.format(x.sales)],
    ['Vendido', (x) => sold(x.revenueMinor)],
  ];
  return (
    <>
      <div className="flex flex-wrap items-end gap-4">
        <Input label="Desde" type="date" value={range.from} max={range.to} onChange={(e) => e.target.value && setRange({ ...range, from: e.target.value })} />
        <Input label="Hasta" type="date" value={range.to} min={range.from} onChange={(e) => e.target.value && setRange({ ...range, to: e.target.value })} />
        <p className="text-xs text-slate-600">Días en hora de {timeZone}, la de la cuenta publicitaria.{r?.syncedAt && ` Leído de Meta: ${when(r.syncedAt)}.`}</p>
      </div>
      <Failure>{error}</Failure>
      {r && (
        <>
          <Card title="En el periodo">
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              {([['Gastado', spend(r.totals.spendMinor)], ['Escribieron desde un anuncio', NUMBER.format(r.totals.arrivals)], ['Ventas atribuidas', NUMBER.format(r.totals.sales)], ['Vendido', sold(r.totals.revenueMinor)]] as const).map(([k, v]) => (
                <div key={k}><dt className="text-slate-600">{k}</dt><dd className="text-lg font-semibold">{v}</dd></div>
              ))}
            </dl>
            <p className="mt-4 text-sm">
              {r.totals.accountMinor === null
                ? 'Meta no ha dado todavía el total de la cuenta en estas fechas.'
                : r.totals.accountMinor === r.totals.spendMinor
                  ? `Coincide con el total que da Meta para la cuenta: ${spend(r.totals.accountMinor)}.`
                  : `Meta da para la cuenta un total de ${spend(r.totals.accountMinor)}: no coincide con la suma de los anuncios.`}{' '}
              Meta puede corregir las cifras durante 28 días.
            </p>
            <p className="mt-2 text-sm">
              Sin atribuir: <strong>{r.unattributed.sales === 1 ? '1 venta' : `${r.unattributed.sales} ventas`}</strong> por {sold(r.unattributed.revenueMinor)}, porque no consta que esa persona llegara desde un anuncio.
            </p>
          </Card>
          <Card title="Por anuncio">
            {r.rows.length === 0 && <p className="text-sm">No hay actividad en estas fechas.</p>}
            {r.rows.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[46rem] text-left text-sm">
                  <thead className="text-xs text-slate-600"><tr><th className="py-2 pr-3 font-medium">Anuncio</th>{columns.map(([name]) => <th key={name} className="px-2 py-2 text-right font-medium">{name}</th>)}</tr></thead>
                  <tbody className="divide-y divide-slate-200">
                    {r.rows.map((x) => (
                      <tr key={x.adId}>
                        <th scope="row" className="py-2 pr-3 font-medium">{x.adName}<span className="block text-xs font-normal text-slate-600">{x.campaignName}{!x.campaignId && ' · creada fuera de Nexus'}</span></th>
                        {columns.map(([name, value]) => <td key={name} className="px-2 py-2 text-right whitespace-nowrap">{value(x)}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <Card title="Ventas y de qué anuncio vienen">
            <p className="mb-3 text-xs text-slate-600">Cada venta se atribuye al último anuncio desde el que escribió esa persona en los {ATTRIBUTION_DAYS} días anteriores.</p>
            {r.sales.length === 0 && <p className="text-sm">No hay ventas en estas fechas.</p>}
            <ul className="divide-y divide-slate-200 text-sm">
              {r.sales.map((s) => (
                <li key={s.id} className="flex flex-wrap justify-between gap-2 py-2">
                  <span><strong>{s.contactName}</strong> <span className="text-slate-600">{when(s.soldAt)}</span><span className="block">{s.ad ? `«${s.ad.name}»${s.ad.campaignName ? `, de ${s.ad.campaignName}` : ''}` : 'Sin atribuir'}</span></span>
                  <span className="font-semibold">{moneyText(s.totalMinor, s.currency)}</span>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </>
  );
}

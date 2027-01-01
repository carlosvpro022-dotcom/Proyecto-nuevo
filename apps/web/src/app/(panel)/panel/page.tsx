'use client';

import { moneyText, usdText, type Dashboard, type Money } from '@nexus/contracts';
import Link from 'next/link';
import { Suspense, type ReactNode } from 'react';
import { AlertList } from '@/components/avisos';
import { PeriodPicker, usePeriod } from '@/components/periodo';
import { Card, Failure } from '@/components/ui';
import { useResource } from '@/lib/api';
import { duration } from '@/lib/format';
import { useLive, useNow } from '@/lib/live';
import { useUser } from '@/lib/user';

const NUMBER = new Intl.NumberFormat('es', { maximumFractionDigits: 2 });
// Con espacio normal, un importe largo salta de línea antes de la moneda y no a mitad de ella.
const amount = (minor: number, currency: string) => moneyText(minor, currency).replace(/\u00a0/g, ' ');
const money = (list: Money[]) => (list.length ? list.map((t) => amount(t.minor, t.currency)).join(' y ') : '—');

export default function DashboardPage() {
  return (
    <Suspense>
      <Panel />
    </Suspense>
  );
}

function Panel() {
  const agent = useUser().role === 'asesor';
  const { days, range, error } = usePeriod();
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Dashboard general</h1>
      <Failure>{error}</Failure>
      {!agent && <AlertList level="critical" />}
      {range && <Figures key={days} days={days} {...range} />}
      {!agent && <AlertList level="warning" />}
    </div>
  );
}

function Figures({ days, from, to }: { days: number; from: string; to: string }) {
  const agent = useUser().role === 'asesor';
  const now = useNow();
  const { data: d, error, reload } = useResource<Dashboard>(`/dashboard?from=${from}&to=${to}`, 60_000);
  useLive(() => void reload());
  if (!d) return error ? <Failure>{error}</Failure> : <p role="status">Cargando…</p>;
  const { pending: p, responses: r, ads } = d;
  const dates = `desde=${from}&hasta=${to}`;
  return (
    <>
      <Failure>{error}</Failure>
      <Card title={agent ? 'Te espera ahora' : 'Pendiente ahora'}>
        <Tiles>
          <Tile label="Por aprobar" value={NUMBER.format(p.approvals)} href="/aprobaciones" />
          <Tile label="Sin leer" value={NUMBER.format(p.unread)} href="/atencion?ver=sin-leer" />
          <Tile label="Esperan respuesta" value={NUMBER.format(p.waiting)} href={`/panel/tiempos?dias=${days}`}>
            {p.waitingSince && `La primera, hace ${duration((now - Date.parse(p.waitingSince)) / 1000)}`}
          </Tile>
          <Tile label="Tareas vencidas" value={NUMBER.format(p.overdueTasks)} href="/crm/tareas" />
          {p.unknown > 0 && (
            <Tile label="Sin saber si salieron" value={NUMBER.format(p.unknown)} href="/aprobaciones">
              Hay que comprobarlo en el destino
            </Tile>
          )}
        </Tiles>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">En los últimos {days} días</h2>
        <PeriodPicker days={days} />
      </div>
      <Card title="Tiempo de respuesta">
        <Tiles>
          <Tile label="Lo habitual" value={r.medianSeconds === null ? '—' : duration(r.medianSeconds)} href={`/panel/tiempos?dias=${days}`}>
            La mitad se contesta antes
          </Tile>
          <Tile label="9 de cada 10, antes de" value={r.slowSeconds === null ? '—' : duration(r.slowSeconds)} href={`/panel/tiempos?dias=${days}`} />
          <Tile label="Respuestas" value={NUMBER.format(r.answered)} href={`/panel/tiempos?dias=${days}`} />
        </Tiles>
      </Card>
      <Card title={agent ? 'Tus ventas' : 'Ventas'}>
        <Tiles>
          <Tile label="Ventas" value={NUMBER.format(d.sales.count)} href={`/crm/ventas?${dates}`} />
          <Tile label="Vendido" value={money(d.sales.totals)} href={`/crm/ventas?${dates}`} />
        </Tiles>
      </Card>
      {ads && (
        <Card title="Publicidad">
          {ads.connected ? (
            <Tiles>
              <Tile label="Gastado" value={amount(ads.spendMinor, ads.currency!)} href={`/marketing/resultados?${dates}`} />
              <Tile label="Vendido desde anuncios" value={ads.salesCurrency ? amount(ads.revenueMinor, ads.salesCurrency) : '—'} href={`/marketing/resultados?${dates}`}>
                {ads.sales === 1 ? '1 venta' : `${NUMBER.format(ads.sales)} ventas`}
              </Tile>
              <Tile label="Retorno" value={ads.ratio === null ? '—' : `${NUMBER.format(ads.ratio)} por 1`} href={`/marketing/resultados?${dates}`}>
                {ads.ratio !== null ? 'Vendido por cada 1 gastado. No descuenta costes' : ads.spendMinor > 0 ? 'Gasto y ventas van en monedas distintas' : 'No se gastó nada'}
              </Tile>
            </Tiles>
          ) : (
            <p className="text-sm">
              La cuenta publicitaria no está conectada.{' '}
              <Link href="/marketing" className="text-marca underline">
                Ver qué falta
              </Link>
            </p>
          )}
        </Card>
      )}

      <Funnel stages={d.funnel} agent={agent} />
      {d.ai && (
        <Card title="Inteligencia artificial, este mes">
          <Tiles>
            <Tile label="Gastado" value={usdText(d.ai.spentMicros)} href="/ia">
              {d.ai.monthlyCapUsd ? `De un tope de ${usdText(d.ai.monthlyCapUsd * 1_000_000)}` : 'Sin tope fijado'}
            </Tile>
          </Tiles>
        </Card>
      )}
      <p className="text-xs text-slate-600">Días en hora de {d.timeZone}. Los tiempos de respuesta cuentan todas las horas, también de noche.</p>
    </>
  );
}

const Tiles = ({ children }: { children: ReactNode }) => <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">{children}</ul>;

/** Una cifra que lleva a donde se ve de qué se compone. */
function Tile({ label, value, href, children }: { label: string; value: string; href: string; children?: ReactNode }) {
  return (
    <li>
      <Link href={href} className="block h-full rounded-md border border-slate-200 p-3 hover:border-marca hover:bg-slate-50">
        <span className="block text-sm text-slate-600">{label}</span>
        <span className="block text-xl font-semibold break-words">{value}</span>
        {children && <span className="mt-1 block text-xs text-slate-600">{children}</span>}
      </Link>
    </li>
  );
}

function Funnel({ stages, agent }: { stages: Dashboard['funnel']; agent: boolean }) {
  const most = Math.max(1, ...stages.map((s) => s.count));
  return (
    <Card title={agent ? 'Tus oportunidades abiertas' : 'Oportunidades abiertas'}>
      <ul className="space-y-1">
        {stages.map((s) => (
          <li key={s.id}>
            <Link href="/crm" className="grid grid-cols-[7rem_1fr_auto] items-center gap-3 rounded-md px-2 py-1.5 text-sm hover:bg-slate-50 sm:grid-cols-[10rem_1fr_12rem]">
              <span className="truncate">{s.name}</span>
              <span aria-hidden className="h-3">
                {s.count > 0 && <span className="block h-full rounded-r bg-marca" style={{ width: `${(s.count / most) * 100}%` }} />}
              </span>
              <span className="text-right">
                <strong>{NUMBER.format(s.count)}</strong>
                {s.totals.length > 0 && <span className="block text-slate-600 sm:inline"> · {money(s.totals)}</span>}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

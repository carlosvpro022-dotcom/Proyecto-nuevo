'use client';

import type { ResponseItem, Responses } from '@nexus/contracts';
import Link from 'next/link';
import { Suspense } from 'react';
import { PeriodPicker, usePeriod } from '@/components/periodo';
import { Card, ChannelChip, Failure } from '@/components/ui';
import { useResource } from '@/lib/api';
import { duration } from '@/lib/format';
import { useLive } from '@/lib/live';
import { whenIn } from '@/lib/marketing';

export default function ResponseTimesPage() {
  return (
    <Suspense>
      <Times />
    </Suspense>
  );
}

function Times() {
  const { days, range, error } = usePeriod();
  return (
    <div className="space-y-6">
      <p>
        <Link href={`/panel?dias=${days}`} className="text-sm text-marca underline">
          Volver al panel
        </Link>
      </p>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Tiempos de respuesta</h1>
        <PeriodPicker days={days} />
      </div>
      <Failure>{error}</Failure>
      {range && <Lists key={days} {...range} />}
    </div>
  );
}

function Lists({ from, to }: { from: string; to: string }) {
  const { data, error, reload } = useResource<Responses>(`/dashboard/responses?from=${from}&to=${to}`, 60_000);
  useLive(() => void reload());
  if (!data) return error ? <Failure>{error}</Failure> : <p role="status">Cargando…</p>;
  return (
    <>
      <Card title={`Esperan respuesta ahora: ${data.waiting.length}`}>
        {data.waiting.length ? <List items={data.waiting} timeZone={data.timeZone} /> : <p className="text-sm">Nadie espera.</p>}
      </Card>
      <Card title="Contestadas en el periodo, primero las que más tardaron">
        {data.answered.length ? <List items={data.answered} timeZone={data.timeZone} /> : <p className="text-sm">Ninguna en estas fechas.</p>}
      </Card>
      <p className="max-w-prose text-xs text-slate-600">
        Se cuenta desde el primer mensaje sin contestar hasta la primera respuesta que salió. Varios mensajes seguidos cuentan como uno. Un envío a varios no es una respuesta. Se ven 500 como mucho.
      </p>
    </>
  );
}

function List({ items, timeZone }: { items: ResponseItem[]; timeZone: string }) {
  return (
    <ul className="divide-y divide-slate-200 text-sm">
      {items.map((i) => (
        <li key={i.conversationId + i.receivedAt} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2">
          <span className="min-w-0">
            <Link href={`/atencion?c=${i.conversationId}`} className="font-medium text-marca underline">
              {i.contactName}
            </Link>{' '}
            <ChannelChip channel={i.channel} />
            <span className="block text-slate-600">
              Escribió el {whenIn(i.receivedAt, timeZone)}
              {i.byName && ` · ${i.byName}`}
            </span>
          </span>
          <strong>{duration(i.seconds)}</strong>
        </li>
      ))}
    </ul>
  );
}

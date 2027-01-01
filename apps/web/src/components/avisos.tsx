'use client';

import type { Alert } from '@nexus/contracts';
import Link from 'next/link';
import { Button, Card, Failure } from '@/components/ui';
import { api, useAction, useResource } from '@/lib/api';
import { useUser } from '@/lib/user';

/** En cualquier pantalla, solo lo que impide trabajar. */
export function AlertBanner() {
  const { data } = useResource<Alert[]>('/alerts', 60_000);
  const critical = data?.filter((a) => a.level === 'critical') ?? [];
  if (!critical.length) return null;
  return (
    <div role="status" className="bg-amber-100 px-6 py-3 text-sm text-amber-950">
      <strong>{critical[0]!.title}.</strong> {critical.length > 1 && `Y ${critical.length - 1} más. `}
      <Link href="/panel" className="underline">
        Ver qué hacer
      </Link>
    </div>
  );
}

/** Lo urgente va arriba del panel y solo si lo hay; el resto, al final. */
export function AlertList({ level }: { level: Alert['level'] }) {
  const owner = useUser().role === 'propietario';
  const { data, error, reload } = useResource<Alert[]>('/alerts', 60_000);
  const { busy, error: failure, run } = useAction();
  const list = data?.filter((a) => a.level === level);
  if (level === 'critical' && !list?.length) return null;
  return (
    <Card title={level === 'critical' ? 'Hay que actuar ya' : 'Avisos del sistema'}>
      <Failure>{error ?? failure}</Failure>
      {list?.length === 0 && <p className="text-sm">Ninguno.</p>}
      <ul className="space-y-3">
        {list?.map((a) => (
          <li key={a.code + a.title} className={`rounded-md border-l-4 px-3 py-2 text-sm ${a.level === 'critical' ? 'border-red-700 bg-red-50' : 'border-amber-500 bg-amber-50'}`}>
            <p className="font-medium">
              <span aria-hidden>{a.level === 'critical' ? '⛔' : '⚠️'}</span> {a.level === 'critical' ? 'Urgente' : 'Atención'}: {a.title}
            </p>
            <p className="mt-1 text-slate-700">{a.detail}</p>
            {a.href && (
              <Link href={a.href} className="text-marca underline">
                Abrir
              </Link>
            )}
            {a.code === 'abandonados' && owner && (
              <Button tone="plain" className="mt-2" disabled={busy} onClick={() => void run(async () => { await api('POST', '/alerts/retry'); await reload(); })}>
                Reintentar
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

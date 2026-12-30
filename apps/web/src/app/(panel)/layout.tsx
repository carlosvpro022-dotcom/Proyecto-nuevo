'use client';

import type { EmergencyStop, Me } from '@nexus/contracts';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { Failure } from '@/components/ui';
import { api, ApiError, messageOf, useResource } from '@/lib/api';
import { UserContext } from '@/lib/user';

/** Los seis departamentos. Los que aún no existen muestran su fase. */
const DEPARTMENTS: Array<{ name: string; href?: string; phase?: number }> = [
  { name: 'Dashboard general', phase: 8 },
  { name: 'Atención y conversaciones', phase: 3 },
  { name: 'CRM y ventas', phase: 5 },
  { name: 'Marketing y publicidad', phase: 7 },
  { name: 'Inteligencia artificial', phase: 6 },
  { name: 'Configuración y seguridad', href: '/configuracion' },
];

export default function PanelLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [me, setMe] = useState<Me>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    api<Me>('GET', '/auth/me').then(
      (m) => (m.session === 'complete' ? setMe(m) : router.replace('/entrar')),
      (e: unknown) => (e instanceof ApiError && e.status === 401 ? router.replace('/entrar') : setError(messageOf(e))),
    );
  }, [router]);

  if (!me) return <div className="p-6">{error ? <Failure>{error}</Failure> : <p role="status">Cargando…</p>}</div>;
  return (
    <UserContext value={me.user}>
      <div className="min-h-dvh lg:grid lg:grid-cols-[16rem_1fr]">
        <Sidebar name={me.user.name} />
        <div className="min-w-0">
          <StopBanner />
          <main className="mx-auto max-w-5xl p-4 sm:p-6">{children}</main>
        </div>
      </div>
    </UserContext>
  );
}

function Sidebar({ name }: { name: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const link = (href: string, label: string) => (
    <Link
      href={href}
      aria-current={pathname === href ? 'page' : undefined}
      className="block rounded-md px-3 py-2 text-sm font-medium hover:bg-slate-100 aria-[current=page]:bg-marca aria-[current=page]:text-white"
    >
      {label}
    </Link>
  );
  return (
    <header className="border-b border-slate-200 bg-white p-4 lg:border-r lg:border-b-0">
      <div className="flex items-center justify-between gap-3 lg:block">
        <p className="font-semibold">Nexus Business AI</p>
        <div className="flex items-center gap-3 lg:mt-1">
          <span className="text-sm text-slate-600">{name}</span>
          <button
            type="button"
            className="text-sm text-marca underline"
            onClick={() => void api('POST', '/auth/logout').finally(() => router.replace('/entrar'))}
          >
            Salir
          </button>
        </div>
      </div>
      <nav aria-label="Departamentos" className="mt-4">
        {link('/aprobaciones', 'Aprobaciones')}
        <ul className="mt-2 border-t border-slate-200 pt-2">
          {DEPARTMENTS.map((d) => (
            <li key={d.name}>
              {d.href ? (
                link(d.href, d.name)
              ) : (
                <span className="hidden justify-between gap-2 px-3 py-2 text-sm text-slate-500 lg:flex">
                  {d.name}
                  <span className="shrink-0 text-xs">Fase {d.phase}</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      </nav>
    </header>
  );
}

function StopBanner() {
  const { data } = useResource<EmergencyStop>('/settings/emergency-stop', 10_000);
  if (!data?.active) return null;
  return (
    <div role="status" className="bg-red-700 px-6 py-3 text-sm text-white">
      <strong>Parada de emergencia activa.</strong> No sale nada del sistema. Motivo: {data.reason}
    </div>
  );
}

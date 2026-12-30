'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useUser } from '@/lib/user';

const TABS = [
  { href: '/atencion', label: 'Conversaciones', all: true },
  { href: '/atencion/contactos', label: 'Contactos', all: true },
  { href: '/atencion/reglas', label: 'Reglas', all: false },
  { href: '/atencion/whatsapp', label: 'WhatsApp', all: true },
];

export function Sections() {
  const pathname = usePathname();
  const agent = useUser().role === 'asesor';
  return (
    <nav aria-label="Atención" className="flex gap-1 overflow-x-auto border-b border-slate-200 bg-white px-3 py-2">
      {TABS.filter((t) => t.all || !agent).map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={pathname === t.href ? 'page' : undefined}
          className="rounded-md px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-100 aria-[current=page]:bg-slate-200 aria-[current=page]:text-slate-900"
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

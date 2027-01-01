'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useUser } from '@/lib/user';

const AREAS = {
  Atención: [
    { href: '/atencion', label: 'Conversaciones' },
    { href: '/atencion/contactos', label: 'Contactos' },
    { href: '/atencion/reglas', label: 'Reglas', staff: true },
    { href: '/atencion/whatsapp', label: 'WhatsApp' },
  ],
  'CRM y ventas': [
    { href: '/crm', label: 'Embudo' },
    { href: '/crm/tareas', label: 'Tareas' },
    { href: '/crm/ventas', label: 'Ventas' },
    { href: '/crm/ajustes', label: 'Productos y etapas', staff: true },
  ],
  'Marketing y publicidad': [
    { href: '/marketing', label: 'Resumen' },
    { href: '/marketing/estrategia', label: 'Estrategia' },
    { href: '/marketing/publicos', label: 'Públicos' },
    { href: '/marketing/anuncios', label: 'Anuncios' },
    { href: '/marketing/campanas', label: 'Campañas' },
    { href: '/marketing/resultados', label: 'Resultados' },
    { href: '/marketing/envios', label: 'Envíos' },
    { href: '/marketing/pagina', label: 'Página' },
  ],
  'Inteligencia artificial': [
    { href: '/ia', label: 'Actividad' },
    { href: '/ia/conocimiento', label: 'Conocimiento' },
    { href: '/ia/evaluacion', label: 'Evaluación', owner: true },
    { href: '/ia/ajustes', label: 'Ajustes', staff: true },
  ],
};

export function Sections({ area = 'Atención' }: { area?: keyof typeof AREAS }) {
  const pathname = usePathname();
  const { role } = useUser();
  const tabs: Array<{ href: string; label: string; staff?: boolean; owner?: boolean }> = AREAS[area];
  return (
    <nav aria-label={area} className="flex gap-1 overflow-x-auto border-b border-slate-200 bg-white px-3 py-2">
      {tabs.filter((t) => (!t.staff || role !== 'asesor') && (!t.owner || role === 'propietario')).map((t) => (
        <Link
          key={t.href}
          href={t.href}
          aria-current={pathname === t.href ? 'page' : undefined}
          className="shrink-0 rounded-md px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-100 aria-[current=page]:bg-slate-200 aria-[current=page]:text-slate-900"
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

'use client';

import { renderTemplate, templateFields, type ConversationStats, type Product, type WhatsAppLibrary } from '@nexus/contracts';
import { useState } from 'react';
import { Sections } from '@/components/atencion/secciones';
import { Button, Card, Failure, LabelChip, when } from '@/components/ui';
import { api, useAction, useResource } from '@/lib/api';
import { useUser } from '@/lib/user';

const QUALITY: Record<string, string> = { GREEN: 'alta', YELLOW: 'media', RED: 'baja' };

export default function WhatsAppPage() {
  const agent = useUser().role === 'asesor';
  const { data, error } = useResource<WhatsAppLibrary>('/whatsapp', 10_000);
  const sync = useAction();
  const c = data?.connection;
  return (
    <div className="space-y-6">
      <Sections />
      <h1 className="text-2xl font-semibold">WhatsApp</h1>
      <Failure>{error ?? sync.error}</Failure>
      <Card title="Conexión">
        {data && !c && <p className="text-sm">El proceso que habla con WhatsApp todavía no ha informado.</p>}
        {c && !c.connected && (
          <p className="text-sm">
            Sin conectar. No se recibe ni se envía nada hasta que se configuren las credenciales de Meta en el servidor.
          </p>
        )}
        {c?.connected && (
          <dl className="space-y-1 text-sm">
            <div>
              <dt className="inline text-slate-600">Número: </dt>
              <dd className="inline">{c.phone ?? '—'}</dd>
            </div>
            <div>
              <dt className="inline text-slate-600">Nombre verificado: </dt>
              <dd className="inline">{c.verifiedName ?? '—'}</dd>
            </div>
            <div>
              <dt className="inline text-slate-600">Calidad según Meta: </dt>
              <dd className="inline">{QUALITY[c.quality ?? ''] ?? 'sin datos'}</dd>
            </div>
            {c.error && <Failure>La última lectura falló: {c.error}</Failure>}
          </dl>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button tone="plain" disabled={sync.busy} onClick={() => void sync.run(() => api('POST', '/whatsapp/sync'))}>
            Actualizar ahora
          </Button>
          <span className="text-xs text-slate-600">{data?.syncedAt ? `Última lectura: ${when(data.syncedAt)}` : 'Sin lecturas'}</span>
        </div>
      </Card>
      {!agent && <Activity />}
      <Card title={`Plantillas aprobadas (${data?.templates.length ?? 0})`}>
        <p className="mb-3 text-sm text-slate-600">Se crean y se envían a revisión en el Administrador de WhatsApp de Meta.</p>
        <ul className="space-y-3">
          {data?.templates.map((t) => (
            <li key={`${t.name}-${t.language}`} className="text-sm">
              <span className="font-medium">{t.name}</span>{' '}
              <span className="text-xs text-slate-600">
                {t.language} · {t.category.toLowerCase()}
                {templateFields(t).unsupported && ' · no se puede enviar desde aquí'}
              </span>
              <p className="whitespace-pre-wrap">{renderTemplate(t, [], [])}</p>
            </li>
          ))}
        </ul>
      </Card>
      <Card title={`Catálogo (${data?.products.length ?? 0})`}>
        <ul className="grid gap-3 sm:grid-cols-2">
          {data?.products.map((p) => (
            <li key={`${p.catalogId}-${p.retailerId}`} className="flex gap-3 text-sm">
              <Photo product={p} />
              <div className="min-w-0">
                <p className="font-medium">{p.name}</p>
                <p className="text-slate-600">
                  {p.price} · {p.availability === 'in stock' ? 'disponible' : (p.availability ?? 'sin datos')}
                </p>
                <p className="text-xs text-slate-600">{p.retailerId}</p>
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

function Photo({ product: p }: { product: Product }) {
  const [broken, setBroken] = useState(false);
  if (!p.imageUrl || broken) return null;
  // eslint-disable-next-line @next/next/no-img-element -- la sirve Meta
  return <img src={p.imageUrl} alt="" loading="lazy" className="size-14 rounded object-cover" onError={() => setBroken(true)} />;
}

function Activity() {
  const { data: s } = useResource<ConversationStats>('/conversations/stats', 30_000);
  if (!s) return null;
  const figures: Array<[string, number]> = [
    ['Conversaciones sin leer', s.unread],
    ['Con texto libre disponible', s.openWindows],
    ['Mensajes recibidos', s.received7d],
    ['Mensajes enviados', s.sent7d],
    ['Mensajes que Meta cobra', s.billable7d],
    ['Envíos fallidos', s.failed7d],
  ];
  return (
    <Card title="Últimos 7 días">
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        {figures.map(([label, value]) => (
          <div key={label} className="flex flex-col-reverse">
            <dt className="text-xs text-slate-600">{label}</dt>
            <dd className="text-2xl font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      {s.failedJobs > 0 && (
        <div className="mt-4">
          <Failure>{s.failedJobs} avisos o adjuntos de WhatsApp no se han podido procesar. Hay que revisarlo en el servidor.</Failure>
        </div>
      )}
      <h3 className="mt-5 mb-2 text-sm font-medium">Contactos por etiqueta</h3>
      <ul className="flex flex-wrap gap-2 text-sm">
        {s.byLabel.map((l) => (
          <li key={l.id}>
            <LabelChip label={l} /> {l.contacts}
          </li>
        ))}
      </ul>
    </Card>
  );
}

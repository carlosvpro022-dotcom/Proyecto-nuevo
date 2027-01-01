'use client';

import {
  DESTINATION_BUTTONS, DESTINATIONS, EXCLUSIONS, moneyText, PLACEMENTS, targetingText, type AdPayload, type AdPiece, type Proposal, type SendPreview,
} from '@nexus/contracts';
import { useState, type ReactNode } from 'react';
import { whenIn } from '@/lib/marketing';

/** El anuncio, dibujado con lo que se va a mandar. Cuando ya existe en Meta, también como lo pinta Meta. */
export function AdPreview({ ad, page, destination }: { ad: Omit<AdPiece, 'adId'>; page: string | null; destination: AdPayload['destination'] }) {
  const [real, setReal] = useState(false);
  return (
    <figure className="w-full max-w-xs space-y-2">
      <div className="overflow-hidden rounded-lg border border-slate-300 bg-white text-sm">
        <p className="px-3 pt-3 font-semibold">{page ?? 'La página del negocio'}</p>
        <p className="px-3 text-xs text-slate-600">Publicidad</p>
        <p className="px-3 py-2 break-words whitespace-pre-wrap">{ad.body}</p>
        {/* eslint-disable-next-line @next/next/no-img-element -- la sirve nuestra API, con sesión */}
        <img src={`/api/files/${ad.fileId}`} alt={`Imagen de «${ad.name}»`} className="max-h-72 w-full bg-slate-100 object-contain" />
        <div className="flex items-center justify-between gap-2 bg-slate-100 px-3 py-2">
          <div className="min-w-0">
            <p className="font-semibold break-words">{ad.headline}</p>
            {ad.description && <p className="text-xs break-words text-slate-600">{ad.description}</p>}
          </div>
          <span className="shrink-0 rounded bg-slate-300 px-2 py-1 text-xs font-medium">{DESTINATION_BUTTONS[destination]}</span>
        </div>
      </div>
      <figcaption className="text-xs text-slate-600">
        {ad.name}
        {ad.previewUrl && (
          <>
            {' · '}
            <button type="button" aria-expanded={real} className="text-marca underline" onClick={() => setReal(!real)}>
              {real ? 'Ocultar la vista de Meta' : 'Ver como lo muestra Meta'}
            </button>
          </>
        )}
      </figcaption>
      {real && ad.previewUrl && (
        <iframe src={ad.previewUrl} title={`Vista de Meta de «${ad.name}»`} sandbox="allow-scripts allow-same-origin" className="h-[32rem] w-full rounded border border-slate-300 bg-white" />
      )}
    </figure>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-3 sm:grid-cols-[9rem_1fr]">
      <dt className="text-slate-600">{name}</dt>
      <dd className="break-words">{children}</dd>
    </div>
  );
}

const EFFECTS: Record<string, string> = {
  'anuncio.crear': 'Se crea en Meta en pausa. No gasta nada hasta que se apruebe también activarla.',
  'anuncio.activar': 'Al aprobarla empieza a gastar en la fecha de inicio, sin más confirmaciones.',
  'anuncio.presupuesto': 'Cambia el total que puede gastar la campaña y cuándo termina.',
  'anuncio.pausar': 'Deja de mostrarse. Meta puede cobrar todavía lo de las últimas horas.',
};

/** Todo lo que hay que mirar antes de aprobar una campaña. */
export function AdContent({ proposal: p }: { proposal: Proposal }) {
  const v = p.payload as unknown as AdPayload;
  const currency = p.currency;
  const money = (minor: number) => (currency ? moneyText(minor, currency) : String(minor));
  const date = (iso: string) => whenIn(iso, v.timeZone);
  return (
    <div className="space-y-4">
      <p className="font-medium">{EFFECTS[p.kind]}</p>
      <dl className="space-y-1.5">
        {currency && (
          <Fact name="Gasto máximo">
            {v.before && <s className="mr-2 text-slate-600">{money(v.before.budgetMinor)}</s>}
            <strong>{money(v.budgetMinor)}</strong> en total
          </Fact>
        )}
        <Fact name="Empieza">{date(v.startsAt)}</Fact>
        <Fact name="Termina">
          {v.before && v.before.endsAt !== v.endsAt && <s className="mr-2 text-slate-600">{date(v.before.endsAt)}</s>}
          {date(v.endsAt)} <span className="text-slate-600">(hora de {v.timeZone.split('/').pop()?.replaceAll('_', ' ')})</span>
        </Fact>
        <Fact name="Público">
          {v.audience.name}: {targetingText(v.audience.targeting)} · {v.country}
        </Fact>
        <Fact name="Ubicaciones">{v.placements.map((x) => PLACEMENTS[x]).join(', ')}</Fact>
        <Fact name="Al tocarlo">{DESTINATIONS[v.destination]}</Fact>
        <Fact name="Categoría">{v.isFinancial ? 'Productos y servicios financieros' : 'Sin categoría especial'}</Fact>
      </dl>
      <div className="flex flex-wrap gap-4">
        {v.ads.map((ad) => (
          <AdPreview key={ad.adId} ad={ad} page={v.pageName} destination={v.destination} />
        ))}
      </div>
    </div>
  );
}

export function Excluded({ counts }: { counts: SendPreview['excluded'] }) {
  const some = Object.entries(counts).filter(([, n]) => n > 0) as Array<[keyof typeof EXCLUSIONS, number]>;
  return <>{some.length ? some.map(([why, n]) => `${EXCLUSIONS[why]}: ${n}`).join(' · ') : 'Nadie'}</>;
}

/** Lo que se aprueba de una vez para todas las personas de la lista. */
export function SendContent({ proposal: p }: { proposal: Proposal }) {
  const v = p.payload as unknown as {
    message: { preview: string }; count: number; excluded: SendPreview['excluded']; labels: string[]; officeHours: boolean; unitCostMinor: number; usesName: boolean;
  };
  return (
    <div className="space-y-3">
      <p className="rounded-md bg-white p-3 break-words whitespace-pre-wrap">{v.message.preview}</p>
      {v.usesName && <p className="text-xs text-slate-600">«{'{nombre}'}» se cambia por el primer nombre de cada persona.</p>}
      <dl className="space-y-1.5">
        <Fact name="Lo reciben">
          <strong>{v.count === 1 ? '1 persona' : `${v.count} personas`}</strong>, {v.labels.length ? `con la etiqueta ${v.labels.map((l) => `«${l}»`).join(' o ')}` : 'todas las que dieron permiso'}
        </Fact>
        <Fact name="Quedan fuera"><Excluded counts={v.excluded} /></Fact>
        {p.currency && <Fact name="Coste estimado">hasta {moneyText(v.count * v.unitCostMinor, p.currency)}, a {moneyText(v.unitCostMinor, p.currency)} por mensaje entregado</Fact>}
        <Fact name="Horario">{v.officeHours ? 'Lunes a viernes de 7 a 19 h y sábados de 8 a 15 h' : 'Sin límite de horario'}</Fact>
      </dl>
      <p className="text-xs text-slate-600">Antes de cada mensaje se vuelve a mirar el permiso. Quien se dé de baja mientras tanto no lo recibe.</p>
    </div>
  );
}

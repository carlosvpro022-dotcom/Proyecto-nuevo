'use client';

import {
  MAX_RECIPIENTS, NAME_TOKEN, parseMoney, renderTemplate, SEND_STATES, templateFields,
  type Label, type MassSend, type SendPreview, type Template, type WhatsAppLibrary,
} from '@nexus/contracts';
import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { Excluded } from '@/components/marketing/anuncio';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, LabelChip, Select, when } from '@/components/ui';
import { api, field, messageOf, useAction, useResource } from '@/lib/api';
import { useCurrency } from '@/lib/crm';
import { useMarketing } from '@/lib/marketing';

export default function SendsPage() {
  const { data, error, reload } = useMarketing<MassSend[]>('/marketing/sends');
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-6">
      <Sections area="Marketing y publicidad" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Envíos a varias personas</h1>
        {!adding && <Button onClick={() => setAdding(true)}>Envío nuevo</Button>}
      </div>
      <p className="max-w-prose text-sm text-slate-700">
        Una plantilla de WhatsApp para quienes dieron permiso de recibir promociones. Una sola aprobación cubre toda la lista, que queda cerrada al aprobarla.
      </p>
      <Failure>{error}</Failure>
      {adding && <NewSend onDone={() => (setAdding(false), void reload())} onCancel={() => setAdding(false)} />}
      {data?.length === 0 && !adding && <p className="text-sm text-slate-600">Todavía no hay ninguno.</p>}
      {data?.map((s) => <SendItem key={s.id} send={s} onChange={() => void reload()} />)}
    </div>
  );
}

function SendItem({ send: s, onChange }: { send: MassSend; onChange: () => void }) {
  const { busy, error, run } = useAction();
  const act = (what: string) => void run(async () => void (await api('POST', `/marketing/sends/${s.id}/${what}`), onChange()));
  const c = s.counts;
  const gone = c.total - c.pending - c.queued;
  return (
    <article aria-label={s.name} className="space-y-3 rounded-lg border border-slate-200 bg-white p-4 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="text-base font-medium">{s.name}</h2>
        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium">{SEND_STATES[s.state]}</span>
      </div>
      <p className="rounded-md bg-slate-50 p-3 break-words whitespace-pre-wrap">{s.preview}</p>
      {s.pausedReason && <p className="text-amber-900">En pausa: {s.pausedReason.toLowerCase()}.</p>}
      {s.state !== 'proposed' && s.state !== 'cancelled' && (
        <>
          <progress aria-label="Avance" className="h-3 w-full" max={c.total} value={gone} />
          <p>
            {gone} de {c.total} · enviados {c.sent} (entregados {c.delivered}, leídos {c.read}) · fallidos {c.failed} · sin enviar {c.skipped}
            {c.unknown > 0 && ` · en duda ${c.unknown}, que no se repiten`}
          </p>
        </>
      )}
      {s.problems.length > 0 && <ul className="list-disc pl-5 text-xs text-slate-700">{s.problems.map((p) => <li key={p.reason}>{p.reason}: {p.count}</li>)}</ul>}
      <Failure>{error}</Failure>
      {s.state === 'proposed' && <p>Espera una decisión en <Link href="/aprobaciones" className="text-marca underline">Aprobaciones</Link>. Lo reciben {c.total}.</p>}
      {s.state === 'sending' && <Button tone="plain" disabled={busy} onClick={() => act('pause')}>Pausar el envío</Button>}
      {s.state === 'paused' && <Button disabled={busy} onClick={() => act('resume')}>Reanudar con los {c.pending} que faltan</Button>}
      <p className="text-xs text-slate-600">{when(s.createdAt)}{s.officeHours && ' · solo en horario permitido'}</p>
    </article>
  );
}

const keyOf = (t: Template) => `${t.name}/${t.language}`;

function NewSend({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const library = useResource<WhatsAppLibrary>('/whatsapp');
  const labels = useResource<Label[]>('/labels').data;
  const currency = useCurrency();
  const { busy, error, run } = useAction();
  const [chosen, setChosen] = useState<string[]>([]);
  const [who, setWho] = useState<{ for: string; preview?: SendPreview; error?: string }>();
  const [key, setKey] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const usable = library.data?.templates.filter((t) => t.category === 'MARKETING' && !templateFields(t).unsupported) ?? [];
  const template = usable.find((t) => keyOf(t) === key) ?? usable[0];
  const fields = template && templateFields(template);
  const list = (where: 'header' | 'body') => Array.from({ length: fields?.[where] ?? 0 }, (_, i) => values[`${where}${i}`] ?? '');
  const wanted = chosen.join();

  useEffect(() => {
    let current = true;
    api<SendPreview>('POST', '/marketing/sends/preview', { labelIds: wanted ? wanted.split(',') : [] }).then(
      (preview) => current && setWho({ for: wanted, preview }),
      (e: unknown) => current && setWho({ for: wanted, error: messageOf(e) }),
    );
    return () => void (current = false);
  }, [wanted]);
  const preview = who?.for === wanted ? who.preview : undefined;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const unitCostMinor = parseMoney(field(form, 'cost'), currency!);
      if (!unitCostMinor) throw new Error('Escribe lo que cobra Meta por mensaje');
      await api('POST', '/marketing/sends', {
        name: field(form, 'name'), labelIds: chosen, template: { name: template!.name, language: template!.language }, header: list('header'), body: list('body'), unitCostMinor,
        officeHours: form.get('hours') === 'on', expected: preview!.count,
      });
      onDone();
    });
  }
  return (
    <Card title="Envío nuevo">
      <form onSubmit={submit} className="space-y-4">
        <Input label="Nombre del envío" name="name" maxLength={120} required hint="Solo lo ve el equipo." />
        <fieldset>
          <legend className="text-sm font-medium text-slate-700">A quién</legend>
          <p className="text-xs text-slate-600">Sin elegir etiqueta, a todas las personas que dieron permiso.</p>
          <div className="mt-2 flex flex-wrap gap-3">
            {labels?.map((l) => (
              <label key={l.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={chosen.includes(l.id)} onChange={() => setChosen(chosen.includes(l.id) ? chosen.filter((x) => x !== l.id) : [...chosen, l.id])} />
                <LabelChip label={l} />
              </label>
            ))}
          </div>
          <div role="status" className="mt-3 rounded-md bg-slate-50 p-3 text-sm">
            {preview ? (
              <>
                <p>Lo recibirían <strong>{preview.count === 1 ? '1 persona' : `${preview.count} personas`}</strong>{preview.sample.length > 0 && `: ${preview.sample.join(', ')}${preview.count > preview.sample.length ? '…' : ''}`}</p>
                <p className="text-slate-600">Quedan fuera: <Excluded counts={preview.excluded} /></p>
                {preview.count > MAX_RECIPIENTS && <p className="text-amber-900">Un envío llega como mucho a {MAX_RECIPIENTS}: repártelo por etiquetas.</p>}
              </>
            ) : (who?.error ?? 'Contando…')}
          </div>
        </fieldset>
        {library.data && !usable.length && <p className="text-sm">No hay plantillas aprobadas de promoción. Se crean en el Administrador de WhatsApp de Meta.</p>}
        {template && fields && (
          <>
            <Select label="Plantilla" value={keyOf(template)} onChange={(e) => (setKey(e.target.value), setValues({}))}>
              {usable.map((t) => <option key={keyOf(t)} value={keyOf(t)}>{t.name} ({t.language})</option>)}
            </Select>
            {(['header', 'body'] as const).flatMap((where) =>
              list(where).map((value, i) => (
                <Input
                  key={`${where}${i}`} label={`${where === 'header' ? 'Cabecera' : 'Texto'}: hueco ${i + 1}`} value={value} required maxLength={where === 'header' ? 60 : 1024}
                  hint={`Escribe ${NAME_TOKEN} para poner el nombre de cada persona.`} onChange={(e) => setValues({ ...values, [`${where}${i}`]: e.target.value })}
                />
              )),
            )}
            <p className="rounded-md bg-slate-100 p-3 text-sm break-words whitespace-pre-wrap">{renderTemplate(template, list('header').map((v, i) => v || `{{${i + 1}}}`), list('body').map((v, i) => v || `{{${i + 1}}}`))}</p>
          </>
        )}
        {currency ? (
          <Input label={`Lo que cobra Meta por mensaje (${currency})`} name="cost" inputMode="decimal" required hint="Está en la tabla de precios de WhatsApp de Meta, en la categoría de marketing de tu país. Sirve para calcular el coste máximo." />
        ) : (
          <p className="text-sm">Falta la moneda del negocio en Configuración.</p>
        )}
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="hours" defaultChecked className="mt-1" />
          <span>Enviar solo de lunes a viernes de 7 a 19 h y los sábados de 8 a 15 h<span className="block text-xs text-slate-600">Es el horario de la Ley 2300 de 2023, sin domingos. Los festivos no se descuentan: no lances un envío en festivo.</span></span>
        </label>
        <Failure>{error}</Failure>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={busy || !template || !currency || !preview?.count || preview.count > MAX_RECIPIENTS}>Enviar a aprobación</Button>
          <Button tone="plain" onClick={onCancel}>Cancelar</Button>
        </div>
      </form>
    </Card>
  );
}

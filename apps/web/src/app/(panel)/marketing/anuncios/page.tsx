'use client';

import type { AdTexts, Creative, FileInfo, Strategy } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { AiMark } from '@/components/ia/fuentes';
import { AdPreview } from '@/components/marketing/anuncio';
import { AskAi, doneRun, Sources, useMarketingAi } from '@/components/marketing/ia';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, Select, Textarea } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';
import { useAdAccount, useMarketing } from '@/lib/marketing';

type Texts = Pick<Creative, 'headline' | 'body' | 'description'>;

export default function CreativesPage() {
  const { data, error, reload } = useMarketing<Creative[]>('/marketing/creatives');
  const page = useAdAccount().data?.connection?.pageName ?? null;
  const [adding, setAdding] = useState<{ n: number; texts?: Texts }>();
  const [editing, setEditing] = useState<string>();
  const done = () => (setAdding(undefined), setEditing(undefined), void reload());
  return (
    <div className="space-y-6">
      <Sections area="Marketing y publicidad" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Anuncios</h1>
        {!adding && <Button onClick={() => setAdding({ n: 0 })}>Anuncio nuevo</Button>}
      </div>
      <WriteCard onUse={(texts) => setAdding((a) => ({ n: (a?.n ?? 0) + 1, texts }))} />
      {adding && (
        <Card title="Anuncio nuevo">
          <CreativeForm key={adding.n} {...(adding.texts ? { texts: adding.texts } : {})} onDone={done} onCancel={() => setAdding(undefined)} />
        </Card>
      )}
      <Failure>{error}</Failure>
      {data?.length === 0 && !adding && <p className="text-sm text-slate-600">Todavía no hay ninguno.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        {data?.map((c) => (
          <article key={c.id} aria-label={c.name} className={`space-y-3 rounded-lg border border-slate-200 bg-white p-4 ${c.isActive ? '' : 'opacity-70'}`}>
            {editing === c.id ? (
              <CreativeForm creative={c} onDone={done} onCancel={() => setEditing(undefined)} />
            ) : (
              <>
                <AdPreview ad={c} page={page} destination="whatsapp" />
                <div className="flex items-center gap-3">
                  <Button tone="plain" onClick={() => setEditing(c.id)}>Cambiar</Button>
                  {!c.isActive && <span className="text-xs">Retirado</span>}
                </div>
              </>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}

function WriteCard({ onUse }: { onUse: (t: Texts) => void }) {
  const strategies = useMarketing<Strategy[]>('/marketing/strategies').data;
  const ai = useMarketingAi('redactar');
  const [chosen, setChosen] = useState('');
  const id = chosen || strategies?.[0]?.id;
  const run = doneRun(ai.run);
  if (!strategies?.length) return <p className="text-sm text-slate-600">Con una estrategia guardada, la IA puede proponer los textos.</p>;
  return (
    <Card title="Textos con la IA">
      <div className="space-y-3">
        <Select label="Para la estrategia" value={id} onChange={(e) => setChosen(e.target.value)}>
          {strategies.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>
        <AskAi ai={ai} label="Proponer textos" {...(id ? { input: { task: 'redactar' as const, strategyId: id } } : {})} />
      </div>
      {run && (
        <div className="mt-4 space-y-3 border-t border-slate-200 pt-4 text-sm">
          <AiMark />
          <ul className="grid gap-3 sm:grid-cols-3">
            {(run.result as AdTexts).options.map((o, i) => (
              <li key={i} className="flex flex-col gap-2 rounded-md bg-slate-50 p-3">
                <p className="font-semibold">{o.headline}</p>
                <p className="break-words whitespace-pre-wrap">{o.body}</p>
                {o.description && <p className="text-xs text-slate-600">{o.description}</p>}
                {o.warnings.map((w) => <p key={w} className="text-xs text-amber-900">{w}</p>)}
                <span className="flex-1" />
                {o.blocked.length ? (
                  <p className="rounded bg-red-100 px-2 py-1 text-xs text-red-900">No se puede usar: dice {o.blocked.map((b) => `«${b}»`).join(', ')}, que no consta en el conocimiento.</p>
                ) : (
                  <Button tone="plain" onClick={() => onUse({ headline: o.headline, body: o.body, description: o.description })}>Usar este texto</Button>
                )}
              </li>
            ))}
          </ul>
          <Sources sources={run.sources} />
        </div>
      )}
    </Card>
  );
}

function CreativeForm({ creative: c, texts, onDone, onCancel }: { creative?: Creative; texts?: Texts; onDone: () => void; onCancel: () => void }) {
  const [photo, setPhoto] = useState<File>();
  const [active, setActive] = useState(c?.isActive ?? true);
  const { busy, error, run } = useAction();
  const initial = c ?? texts;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const fileId = photo ? (await api<FileInfo>('POST', `/files?${new URLSearchParams({ name: photo.name, mime: photo.type }).toString()}`, photo)).id : c?.fileId;
      await api(c ? 'PUT' : 'POST', `/marketing/creatives${c ? `/${c.id}` : ''}`, {
        name: field(form, 'name'), headline: field(form, 'headline'), body: field(form, 'body'), description: field(form, 'description'), fileId, isActive: active,
      });
      onDone();
    });
  }
  return (
    <form onSubmit={submit} className="space-y-4">
      <Input label="Nombre interno" name="name" maxLength={120} required defaultValue={c?.name} hint="Solo lo ve el equipo." />
      <Textarea label="Texto principal" name="body" maxLength={500} required defaultValue={initial?.body} />
      <Input label="Título" name="headline" maxLength={40} required defaultValue={initial?.headline} hint="Hasta 40 caracteres." />
      <Input label="Descripción (opcional)" name="description" maxLength={60} defaultValue={initial?.description ?? ''} />
      <Input
        label={c ? 'Cambiar la imagen (opcional)' : 'Imagen'} type="file" accept="image/jpeg,image/png" required={!c} onChange={(e) => setPhoto(e.target.files?.[0])}
        hint="JPG o PNG, hasta 5 MB. Cuadrada, de al menos 1080 por 1080."
      />
      {c && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Disponible para campañas nuevas
        </label>
      )}
      <Failure>{error}</Failure>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>Guardar anuncio</Button>
        <Button tone="plain" onClick={onCancel}>Cancelar</Button>
      </div>
    </form>
  );
}

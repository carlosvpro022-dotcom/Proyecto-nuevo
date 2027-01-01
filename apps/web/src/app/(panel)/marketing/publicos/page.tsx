'use client';

import { financialObstacle, GENDERS, LOOKUPS, targetingText, type Audience, type LookupInput, type LookupItem, type Targeting } from '@nexus/contracts';
import { useEffect, useState, type FormEvent } from 'react';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, Select } from '@/components/ui';
import { api, field, messageOf, useAction } from '@/lib/api';
import { useAdAccount, useMarketing } from '@/lib/marketing';

const EMPTY: Targeting = { regions: [], cities: [], ageMin: 18, ageMax: 65, gender: 'todos', interests: [] };
const NUMBER = new Intl.NumberFormat('es');

export default function AudiencesPage() {
  const { data, error, reload } = useMarketing<Audience[]>('/marketing/audiences');
  const [editing, setEditing] = useState<string>();
  const done = () => (setEditing(undefined), void reload());
  return (
    <div className="space-y-6">
      <Sections area="Marketing y publicidad" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Públicos</h1>
        {!editing && <Button onClick={() => setEditing('new')}>Público nuevo</Button>}
      </div>
      <p className="max-w-prose text-sm text-slate-700">
        A quién se muestran los anuncios. No se suben listas de clientes a Meta. En un anuncio de productos financieros, Meta solo deja elegir el lugar.
      </p>
      <Failure>{error}</Failure>
      {editing === 'new' && <Card title="Público nuevo"><AudienceForm onDone={done} onCancel={() => setEditing(undefined)} /></Card>}
      {data?.length === 0 && !editing && <p className="text-sm text-slate-600">Todavía no hay ninguno.</p>}
      {data?.map((a) => (
        <article key={a.id} aria-label={a.name} className={`space-y-2 rounded-lg border border-slate-200 bg-white p-4 text-sm ${a.isActive ? '' : 'opacity-70'}`}>
          <h2 className="font-medium">{a.name}{!a.isActive && ' (retirado)'}</h2>
          {editing === a.id ? (
            <AudienceForm audience={a} onDone={done} onCancel={() => setEditing(undefined)} />
          ) : (
            <>
              <p>{targetingText(a.targeting)}</p>
              <p className="text-slate-600">
                {!a.reach ? 'Calculando el alcance…' : 'error' in a.reach ? `Meta no dio el alcance: ${a.reach.error}` : `Entre ${NUMBER.format(a.reach.from)} y ${NUMBER.format(a.reach.to)} personas al mes, según Meta`}
              </p>
              {financialObstacle(a.targeting) && <p className="text-amber-900">No sirve para productos financieros: {financialObstacle(a.targeting)!.toLowerCase()}.</p>}
              <Button tone="plain" onClick={() => setEditing(a.id)}>Cambiar</Button>
            </>
          )}
        </article>
      ))}
    </div>
  );
}

function AudienceForm({ audience, onDone, onCancel }: { audience?: Audience; onDone: () => void; onCancel: () => void }) {
  const [t, setT] = useState<Targeting>(audience?.targeting ?? EMPTY);
  const [active, setActive] = useState(audience?.isActive ?? true);
  const { busy, error, run } = useAction();
  const connected = useAdAccount().data?.connection?.connected;
  const obstacle = financialObstacle(t);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = field(new FormData(event.currentTarget), 'name');
    void run(async () => {
      await api(audience ? 'PUT' : 'POST', `/marketing/audiences${audience ? `/${audience.id}` : ''}`, { name, targeting: t, isActive: active });
      onDone();
    });
  }
  const without = <T,>(list: T[], item: T) => list.filter((x) => x !== item);
  return (
    <form onSubmit={submit} className="space-y-4">
      <Input label="Nombre del público" name="name" maxLength={120} required defaultValue={audience?.name} />
      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">Dónde</legend>
        {!t.regions.length && !t.cities.length && <p className="text-sm text-slate-600">Todo el país.</p>}
        <ul className="space-y-2 empty:hidden">
          {t.regions.map((r) => <Chosen key={r.key} name={r.name} onRemove={() => setT({ ...t, regions: without(t.regions, r) })} />)}
          {t.cities.map((c) => (
            <Chosen key={c.key} name={c.name} onRemove={() => setT({ ...t, cities: without(t.cities, c) })}>
              <label className="flex items-center gap-2 text-sm">
                Radio en km
                <input
                  type="number" min={17} max={80} required value={c.radiusKm || ''} className="w-20 rounded-md border border-slate-300 px-2 py-1"
                  onChange={(e) => setT({ ...t, cities: t.cities.map((x) => (x === c ? { ...c, radiusKm: Number(e.target.value) } : x)) })}
                />
              </label>
            </Chosen>
          ))}
        </ul>
        {connected ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Finder kind="region" onPick={(i) => t.regions.some((r) => r.key === i.key) || setT({ ...t, regions: [...t.regions, i] })} />
            <Finder kind="ciudad" onPick={(i) => t.cities.some((c) => c.key === i.key) || setT({ ...t, cities: [...t.cities, { ...i, radiusKm: 30 }] })} />
          </div>
        ) : (
          <p className="text-xs text-slate-600">Para buscar lugares e intereses hace falta conectar la cuenta publicitaria.</p>
        )}
      </fieldset>
      <details open={obstacle !== null}>
        <summary className="cursor-pointer text-sm font-medium">Edad, sexo e intereses (no se admiten en productos financieros)</summary>
        <div className="mt-3 space-y-3">
          <div className="grid gap-4 sm:grid-cols-3">
            <Input label="Desde (años)" type="number" min={18} max={65} required value={t.ageMin || ''} onChange={(e) => setT({ ...t, ageMin: Number(e.target.value) })} />
            <Input label="Hasta (65 es «o más»)" type="number" min={18} max={65} required value={t.ageMax || ''} onChange={(e) => setT({ ...t, ageMax: Number(e.target.value) })} />
            <Select label="Sexo" value={t.gender} onChange={(e) => setT({ ...t, gender: e.target.value as Targeting['gender'] })}>
              {Object.entries(GENDERS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </div>
          <ul className="space-y-2 empty:hidden">
            {t.interests.map((i) => <Chosen key={i.id} name={i.name} onRemove={() => setT({ ...t, interests: without(t.interests, i) })} />)}
          </ul>
          {connected && <Finder kind="interes" onPick={(i) => t.interests.some((x) => x.id === i.key) || setT({ ...t, interests: [...t.interests, { id: i.key, name: i.name }] })} />}
        </div>
      </details>
      {obstacle && <p className="text-sm text-amber-900">{obstacle}.</p>}
      {audience && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Disponible para campañas nuevas
        </label>
      )}
      <Failure>{error}</Failure>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>Guardar público</Button>
        <Button tone="plain" onClick={onCancel}>Cancelar</Button>
      </div>
    </form>
  );
}

function Chosen({ name, onRemove, children }: { name: string; onRemove: () => void; children?: React.ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-md bg-slate-100 px-3 py-2 text-sm">
      <span className="font-medium">{name}</span>
      {children}
      <button type="button" aria-label={`Quitar ${name}`} className="text-marca underline" onClick={onRemove}>Quitar</button>
    </li>
  );
}

interface Found { items: LookupItem[] | null; error: string | null }
/** Busca en las listas de Meta. Lo consulta el proceso que tiene la credencial, así que tarda un momento. */
function Finder({ kind, onPick }: { kind: LookupInput['kind']; onPick: (item: LookupItem) => void }) {
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState<string>();
  const [found, setFound] = useState<Found>();
  const label = LOOKUPS[kind].toLowerCase();

  useEffect(() => {
    if (!pending) return;
    let tries = 0;
    const timer = setInterval(() => {
      const give = (f: Found) => (setFound(f), setPending(undefined));
      api<Found>('GET', `/marketing/lookups/${pending}`).then(
        (f) => (f.items || f.error ? give(f) : ++tries > 20 && give({ items: null, error: 'Meta tarda en contestar. Prueba otra vez' })),
        (e: unknown) => give({ items: null, error: messageOf(e) }),
      );
    }, 700);
    return () => clearInterval(timer);
  }, [pending]);

  function search() {
    if (query.trim().length < 2) return setFound({ items: null, error: 'Escribe al menos dos letras' });
    setFound(undefined);
    api<{ id: string }>('POST', '/marketing/lookups', { kind, query }).then((r) => setPending(r.id), (e: unknown) => setFound({ items: null, error: messageOf(e) }));
  }
  return (
    <div className="space-y-2">
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <Input
            label={`Buscar ${label}`} value={query} maxLength={80} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              search();
            }}
          />
        </div>
        <Button tone="plain" disabled={!!pending} aria-label={`Buscar ${label} en Meta`} onClick={search}>{pending ? 'Buscando…' : 'Buscar'}</Button>
      </div>
      {found?.error && <Failure>{found.error}</Failure>}
      {found?.items?.length === 0 && <p className="text-sm text-slate-600">Meta no encontró nada con ese nombre.</p>}
      <ul className="flex flex-wrap gap-2 empty:hidden">
        {found?.items?.map((i) => (
          <li key={i.key}>
            <button type="button" className="rounded-full border border-slate-300 bg-white px-3 py-1 text-sm hover:bg-slate-100" onClick={() => (onPick(i), setFound(undefined), setQuery(''))}>
              Añadir {i.name}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

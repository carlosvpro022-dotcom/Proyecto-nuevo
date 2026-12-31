'use client';

import { CHANNELS, type Contact, type Label } from '@nexus/contracts';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { OpportunityLinks } from '@/components/crm/oportunidad';
import { SaleForm } from '@/components/crm/venta';
import { Button, ChannelChip, Failure, Input, Textarea } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { useUser } from '@/lib/user';
import { Consents, PersonalData } from './datos';

export function ContactCard({ contact: c, onChange }: { contact: Contact; onChange: () => void }) {
  const { data: labels } = useResource<Label[]>('/labels');
  const owner = useUser().role === 'propietario';
  const [selling, setSelling] = useState(false);
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  const patch = (body: object) =>
    run(async () => {
      await api('PATCH', `/contacts/${c.id}`, body);
      onChange();
    });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaved(false);
    void patch({ name: field(form, 'name'), notes: field(form, 'notes') }).then(setSaved);
  }
  // Se marca al momento; si el servidor lo rechaza, vuelve a lo que había.
  const [picked, setPicked] = useState(() => c.labels.map((l) => l.id));
  function toggle(id: string) {
    const labelIds = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
    setPicked(labelIds);
    void run(async () => {
      await api('PUT', `/contacts/${c.id}/labels`, { labelIds });
      onChange();
    }).then((ok) => ok || setPicked(picked));
  }

  return (
    <div className="space-y-5">
      <dl className="space-y-1 text-sm">
        <div>
          <dt className="inline text-slate-600">Teléfono: </dt>
          <dd className="inline">{c.phone ? `+${c.phone}` : 'no lo ha compartido'}</dd>
        </div>
        <div>
          <dt className="inline text-slate-600">Nombre en su perfil: </dt>
          <dd className="inline">{c.profileName ?? '—'}</dd>
        </div>
        {c.conversations.length > 0 && (
          <div>
            <dt className="inline text-slate-600">Conversaciones: </dt>
            <dd className="inline">
              {c.conversations.map((v) => (
                <Link key={v.id} href={`/atencion?c=${v.id}`} className="mr-2 text-marca underline">
                  {CHANNELS[v.channel]}
                </Link>
              ))}
            </dd>
          </div>
        )}
      </dl>
      <form onSubmit={submit} className="space-y-3">
        <Input label="Nombre" name="name" defaultValue={c.customName ?? ''} maxLength={120} />
        <Textarea label="Notas internas" name="notes" defaultValue={c.notes ?? ''} maxLength={4000} hint="El cliente no las ve." />
        <Button type="submit" disabled={busy}>
          Guardar
        </Button>
        {saved && !busy && <span role="status" className="ml-3 text-sm text-green-800">Guardado</span>}
      </form>
      <fieldset>
        <legend className="text-sm font-medium text-slate-700">Etiquetas</legend>
        {labels?.map((l) => (
          <label key={l.id} className="mt-1 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={picked.includes(l.id)} disabled={busy} onChange={() => toggle(l.id)} />
            <span aria-hidden className="size-2.5 rounded-full" style={{ backgroundColor: l.color }} />
            {l.name}
          </label>
        ))}
      </fieldset>
      <Consents contact={c} onChange={onChange} />
      <section aria-label="Ventas" className="space-y-3 text-sm">
        <h3 className="font-medium text-slate-700">Ventas</h3>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <OpportunityLinks contactId={c.id} from={{ contactId: c.id }} />
          <button type="button" aria-expanded={selling} className="text-marca underline" onClick={() => setSelling(!selling)}>
            {selling ? 'No registrar venta' : 'Registrar venta'}
          </button>
        </div>
        {selling && <SaleForm link={{ contactId: c.id }} onDone={() => setSelling(false)} />}
      </section>
      <Merge contact={c} onChange={onChange} />
      <Failure>{error}</Failure>
      <Button
        tone={c.isBlocked ? 'plain' : 'danger'}
        disabled={busy}
        onClick={() => {
          if (c.isBlocked || confirm(`¿Bloquear a ${c.name}? Nadie del equipo podrá escribirle.`)) void patch({ isBlocked: !c.isBlocked });
        }}
      >
        {c.isBlocked ? 'Desbloquear' : 'Bloquear'}
      </Button>
      <p className="text-xs text-slate-600">
        Bloquear impide que el equipo le escriba. Sus mensajes se siguen recibiendo.
      </p>
      {owner && <PersonalData contact={c} onChange={onChange} />}
    </div>
  );
}

/** La misma persona puede escribir por los dos canales: aquí se juntan sus fichas, y se separan si fue un error. */
function Merge({ contact: c, onChange }: { contact: Contact; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const { busy, error, run } = useAction();
  const act = (action: 'merge' | 'unmerge', body?: object) =>
    void run(async () => {
      await api('POST', `/contacts/${c.id}/${action}`, body);
      setOpen(false);
      onChange();
    });

  if (c.merge) {
    return (
      <div className="space-y-2 rounded-md bg-slate-50 p-3 text-sm">
        <p>
          Unida con la ficha de <strong>{c.merge.name}</strong>. Si no son la misma persona, sepáralas: cada una recupera sus datos y su
          conversación.
        </p>
        <Button tone="plain" disabled={busy} onClick={() => act('unmerge')}>
          Separar las fichas
        </Button>
        <Failure>{error}</Failure>
      </div>
    );
  }
  // Con conversación en los dos canales no queda nada que unir.
  if (c.conversations.length !== 1) return null;
  return (
    <div className="space-y-3">
      <Button tone="plain" aria-expanded={open} onClick={() => setOpen(!open)}>
        Unir con otra ficha
      </Button>
      {open && (
        <div className="space-y-2 rounded-md bg-slate-50 p-3">
          <Input
            label="Buscar la otra ficha"
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            hint="Solo aparecen las que tienen conversación en el otro canal. Se conserva todo y se puede deshacer."
          />
          <Candidates contact={c} search={search.trim()} busy={busy} onPick={(from) => act('merge', { from })} />
          <Failure>{error}</Failure>
        </div>
      )}
    </div>
  );
}

function Candidates(props: { contact: Contact; search: string; busy: boolean; onPick: (id: string) => void }) {
  const { contact: c, search, busy, onPick } = props;
  const { data, error } = useResource<Contact[]>(`/contacts?${new URLSearchParams({ q: search }).toString()}`);
  const own = c.conversations.map((v) => v.channel);
  const others = data?.filter((o) => o.id !== c.id && o.conversations.length === 1 && !own.includes(o.conversations[0]!.channel)).slice(0, 8);
  return (
    <>
      <Failure>{error}</Failure>
      {others?.length === 0 && <p className="text-sm text-slate-600">No hay fichas que coincidan.</p>}
      <ul className="space-y-1">
        {others?.map((o) => (
          <li key={o.id} className="flex items-center gap-2 text-sm">
            <ChannelChip channel={o.conversations[0]!.channel} />
            <span className="min-w-0 flex-1 truncate">
              {o.name} {o.phone && `· +${o.phone}`}
            </span>
            <Button tone="plain" disabled={busy} aria-label={`Unir con ${o.name}`} onClick={() => onPick(o.id)}>
              Unir
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
}

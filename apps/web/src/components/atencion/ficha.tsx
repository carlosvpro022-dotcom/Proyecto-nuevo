'use client';

import type { Contact, Label } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { Button, Failure, Input, Textarea } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';

export function ContactCard({ contact: c, onChange }: { contact: Contact; onChange: () => void }) {
  const { data: labels } = useResource<Label[]>('/labels');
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
          <dd className="inline">{c.phone ? `+${c.phone}` : 'WhatsApp no lo comparte'}</dd>
        </div>
        <div>
          <dt className="inline text-slate-600">Nombre en WhatsApp: </dt>
          <dd className="inline">{c.profileName ?? '—'}</dd>
        </div>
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
    </div>
  );
}

'use client';

import type { Contact, Conversation, Label } from '@nexus/contracts';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ImportDialog } from '@/components/atencion/datos';
import { ContactCard } from '@/components/atencion/ficha';
import { Sections } from '@/components/secciones';
import { Button, Card, ChannelChip, Dialog, Failure, Input, LabelChip, Select } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { useUser } from '@/lib/user';

export default function ContactsPage() {
  const router = useRouter();
  const agent = useUser().role === 'asesor';
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [labelId, setLabelId] = useState('');
  const [importing, setImporting] = useState(false);
  const [open, setOpen] = useState<string>();
  const labels = useResource<Label[]>('/labels');
  const query = new URLSearchParams({ q: search, ...(labelId ? { labelId } : {}) }).toString();
  const { data, error, reload } = useResource<Contact[]>(`/contacts?${query}`);
  const { error: actionError, run } = useAction();
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);
  const current = data?.find((c) => c.id === open);

  const write = (c: Contact) =>
    void run(async () => {
      const id = c.conversations[0]?.id ?? (await api<Conversation>('POST', '/conversations', { phone: c.phone })).id;
      router.push(`/atencion?c=${id}`);
    });

  return (
    <div className="space-y-6">
      <Sections />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Contactos</h1>
        {!agent && (
          <Button tone="plain" onClick={() => setImporting(true)}>
            Importar
          </Button>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label="Buscar" type="search" value={typed} onChange={(e) => setTyped(e.target.value)} />
        <Select label="Etiqueta" value={labelId} onChange={(e) => setLabelId(e.target.value)}>
          <option value="">Todas</option>
          {labels.data?.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </Select>
      </div>
      <Failure>{error ?? actionError}</Failure>
      {data?.length === 0 && <p className="text-sm text-slate-600">No hay contactos que mostrar.</p>}
      <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white empty:hidden">
        {data?.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-3 p-3">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">
                {c.name} {c.isBlocked && <span className="text-xs text-red-800">Bloqueado</span>}
              </p>
              <p className="text-sm text-slate-600">{c.phone ? `+${c.phone}` : 'Sin teléfono visible'}</p>
              <p className="mt-1 flex flex-wrap gap-1">
                {c.conversations.map((v) => (
                  <ChannelChip key={v.id} channel={v.channel} />
                ))}
                {c.labels.map((l) => (
                  <LabelChip key={l.id} label={l} />
                ))}
              </p>
            </div>
            <Button tone="plain" onClick={() => setOpen(c.id)}>
              Ficha
            </Button>
            <Button onClick={() => write(c)}>Conversar</Button>
          </li>
        ))}
      </ul>
      {!agent && labels.data && <Labels labels={labels.data} onChange={() => (void labels.reload(), void reload())} />}
      {importing && <ImportDialog onClose={() => setImporting(false)} onDone={() => void reload()} />}
      {current && (
        <Dialog title={current.name} onClose={() => setOpen(undefined)}>
          <ContactCard key={current.merge?.id} contact={current} onChange={() => void reload()} />
        </Dialog>
      )}
    </div>
  );
}

function Labels({ labels, onChange }: { labels: Label[]; onChange: () => void }) {
  const { busy, error, run } = useAction();
  function submit(event: FormEvent<HTMLFormElement>, id?: string) {
    event.preventDefault();
    const form = event.currentTarget;
    const f = new FormData(form);
    void run(async () => {
      await api(id ? 'PUT' : 'POST', id ? `/labels/${id}` : '/labels', { name: field(f, 'name'), color: field(f, 'color') });
      if (!id) form.reset();
      onChange();
    });
  }
  const fields = (l?: Label) => (
    <>
      <input
        name="name"
        aria-label={l ? `Nombre de ${l.name}` : 'Nombre de la etiqueta nueva'}
        placeholder="Etiqueta nueva"
        defaultValue={l?.name}
        maxLength={40}
        required
        className="min-w-0 flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm"
      />
      <input name="color" type="color" aria-label={`Color de ${l?.name ?? 'la etiqueta nueva'}`} defaultValue={l?.color ?? '#475569'} className="h-9 w-12" />
    </>
  );
  return (
    <Card title="Etiquetas">
      <div className="space-y-2">
        {labels.map((l) => (
          <form key={l.id} onSubmit={(e) => submit(e, l.id)} className="flex flex-wrap items-center gap-2">
            {fields(l)}
            <Button type="submit" tone="plain" disabled={busy}>
              Guardar
            </Button>
            <Button
              tone="plain"
              disabled={busy}
              aria-label={`Borrar ${l.name}`}
              onClick={() => {
                if (confirm(`¿Borrar la etiqueta ${l.name}? Se quitará de todos los contactos.`)) {
                  void run(async () => {
                    await api('DELETE', `/labels/${l.id}`);
                    onChange();
                  });
                }
              }}
            >
              Borrar
            </Button>
          </form>
        ))}
        <form onSubmit={submit} className="flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3">
          {fields()}
          <Button type="submit" disabled={busy}>
            Crear
          </Button>
        </form>
        <Failure>{error}</Failure>
      </div>
    </Card>
  );
}

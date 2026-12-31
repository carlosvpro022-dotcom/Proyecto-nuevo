'use client';

import { KNOWLEDGE_KINDS, KNOWLEDGE_MAX_CHARS, type KnowledgeItem } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, Select, Textarea, when } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { useUser } from '@/lib/user';

export default function KnowledgePage() {
  const owner = useUser().role === 'propietario';
  const { data, error, reload } = useResource<KnowledgeItem[]>('/ai/knowledge');
  const [editing, setEditing] = useState<string>();
  const used = (data ?? []).filter((k) => k.isActive).reduce((n, k) => n + k.title.length + k.body.length, 0);
  const done = () => {
    setEditing(undefined);
    void reload();
  };
  return (
    <div className="space-y-6">
      <Sections area="Inteligencia artificial" />
      <h1 className="text-2xl font-semibold">Conocimiento</h1>
      <p className="max-w-prose text-sm text-slate-700">
        Lo único que la IA puede dar por cierto sobre el negocio. Un borrador con una cifra, un enlace o un teléfono que no esté aquí se descarta solo.
        {!owner && ' Lo mantiene el propietario.'}
      </p>
      <Failure>{error}</Failure>
      {owner && data && (
        <Card title="Añadir">
          <Item key={data.length} item={null} onDone={done} />
        </Card>
      )}
      {data?.length === 0 && <p className="text-sm">Está vacío: a todo lo que le pregunten dirá que tiene que consultarlo.</p>}
      <ul className="space-y-3">
        {data?.map((k) => (
          <li key={k.id}>
            <Card>
              {editing === k.id ? (
                <Item item={k} onDone={done} />
              ) : (
                <article aria-label={k.title} className="text-sm">
                  <h2 className="font-semibold">
                    {k.title} {!k.isActive && <span className="rounded-full bg-slate-200 px-2 py-0.5 text-xs font-medium">No se usa</span>}
                  </h2>
                  <p className="my-2 break-words whitespace-pre-wrap">{k.body}</p>
                  <p className="text-xs text-slate-600">
                    {KNOWLEDGE_KINDS[k.kind]} · {when(k.updatedAt)}
                    {k.updatedByName && `, ${k.updatedByName}`}
                  </p>
                  {owner && (
                    <Button tone="plain" className="mt-3" aria-label={`Editar ${k.title}`} onClick={() => setEditing(k.id)}>
                      Editar
                    </Button>
                  )}
                </article>
              )}
            </Card>
          </li>
        ))}
      </ul>
      {used > 0 && (
        <p className="text-xs text-slate-600">
          En uso: {used.toLocaleString('es')} de {KNOWLEDGE_MAX_CHARS.toLocaleString('es')} letras. Cuanto más hay, más cuesta cada borrador.
        </p>
      )}
    </div>
  );
}

function Item({ item, onDone }: { item: KnowledgeItem | null; onDone: () => void }) {
  const { busy, error, run } = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      await api(item ? 'PUT' : 'POST', item ? `/ai/knowledge/${item.id}` : '/ai/knowledge', {
        kind: field(form, 'kind'), title: field(form, 'title'), body: field(form, 'body'), isActive: item ? form.has('active') : true,
      });
      onDone();
    });
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Select label="Tipo" name="kind" defaultValue={item?.kind ?? 'producto'}>
          {Object.entries(KNOWLEDGE_KINDS).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </Select>
        <Input label="Título" name="title" defaultValue={item?.title} maxLength={120} required />
      </div>
      <Textarea label="Texto" name="body" defaultValue={item?.body} maxLength={4000} required hint="Con las cifras en números y su unidad: «1,8 % mensual», «de 12 a 36 meses»." />
      {item && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="active" defaultChecked={item.isActive} />
          La IA lo usa
        </label>
      )}
      <Failure>{error}</Failure>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>
          {item ? 'Guardar' : 'Añadir'}
        </Button>
        {item && (
          <>
            <Button tone="plain" onClick={onDone}>
              Volver
            </Button>
            <Button tone="plain" disabled={busy} onClick={() => void run(async () => {
              await api('DELETE', `/ai/knowledge/${item.id}`);
              onDone();
            })}>
              Borrar
            </Button>
          </>
        )}
      </div>
    </form>
  );
}

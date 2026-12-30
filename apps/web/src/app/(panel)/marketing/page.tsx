'use client';

import type { FacebookPage, FileInfo, MessengerSettings, PageAction, PageComment, PagePost, Proposal } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { ProposalItem } from '@/components/propuesta';
import { Button, Card, Failure, Input, Textarea, when } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { useLive } from '@/lib/live';
import { useUser } from '@/lib/user';

type Propose = (action: PageAction) => Promise<void>;
const OPEN = ['pending', 'approved', 'executing', 'unknown'];

export default function MarketingPage() {
  const { data, error, reload } = useResource<FacebookPage>('/page', 15_000);
  const proposals = useResource<Proposal[]>('/proposals', 4_000);
  useLive(() => void reload());
  const open = proposals.data?.filter((p) => p.kind.startsWith('pagina.') && OPEN.includes(p.state)) ?? [];
  const propose: Propose = async (action) => {
    await api('POST', '/page/actions', action);
    await proposals.reload();
    // Lo nuevo aparece arriba, a la espera de aprobación.
    document.getElementById('por-aprobar')?.scrollIntoView({ block: 'start' });
  };
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Marketing y publicidad</h1>
        <p className="mt-1 text-sm text-slate-600">Página de Facebook. Las campañas llegan en la fase 7.</p>
      </div>
      <Failure>{error ?? proposals.error}</Failure>
      <Connection page={data} onChange={() => void reload()} />
      <section id="por-aprobar" aria-label="Por aprobar y programado" className="space-y-3">
        <h2 className="font-semibold">Por aprobar y programado ({open.length})</h2>
        {open.length === 0 && <p className="text-sm text-slate-600">Nada pendiente. Lo que prepares aquí no sale hasta que alguien lo apruebe.</p>}
        {open.map((p) => (
          <ProposalItem key={p.id} proposal={p} onChange={async () => void (await Promise.all([proposals.reload(), reload()]))} />
        ))}
      </section>
      <NewPost propose={propose} />
      <section aria-label="Publicaciones" className="space-y-3">
        <h2 className="font-semibold">Publicaciones</h2>
        {data?.posts.length === 0 && <p className="text-sm text-slate-600">Todavía no hay publicaciones.</p>}
        {data?.posts.map((p) => (
          <Post key={p.id} post={p} propose={propose} />
        ))}
      </section>
    </div>
  );
}

function Connection({ page, onChange }: { page: FacebookPage | undefined; onChange: () => void }) {
  const owner = useUser().role === 'propietario';
  const settings = useResource<MessengerSettings>('/settings/messenger');
  const { busy, error, run } = useAction();
  const c = page?.connection;
  return (
    <Card title="Conexión">
      {page && !c && <p className="text-sm">El proceso que habla con Facebook todavía no ha informado.</p>}
      {c && !c.connected && (
        <p className="text-sm">Sin conectar. No se publica ni llegan mensajes de Messenger hasta que se configure la página en el servidor.</p>
      )}
      {c?.connected && (
        <p className="text-sm">
          Página: <strong>{c.name ?? '—'}</strong>
        </p>
      )}
      {c?.error && <Failure>La última lectura falló: {c.error}</Failure>}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          tone="plain"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await api('POST', '/whatsapp/sync');
              onChange();
            })
          }
        >
          Actualizar ahora
        </Button>
        <span className="text-xs text-slate-600">{page?.syncedAt ? `Última lectura: ${when(page.syncedAt)}` : 'Sin lecturas'}</span>
      </div>
      {settings.data && (
        <label className="mt-4 flex items-start gap-2 border-t border-slate-200 pt-4 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={settings.data.humanAgent}
            disabled={!owner || busy}
            onChange={(e) => {
              const humanAgent = e.target.checked;
              void run(async () => {
                await api('PUT', '/settings/messenger', { humanAgent });
                await settings.reload();
              });
            }}
          />
          <span>
            Meta nos ha concedido responder en Messenger hasta 7 días
            <span className="block text-xs text-slate-600">
              Márcalo solo si Meta aprobó el permiso «Human Agent» de la aplicación. Sin él, el plazo es de 24 h y Meta rechazaría el mensaje.
              {!owner && ' Lo cambia el propietario.'}
            </span>
          </span>
        </label>
      )}
      <Failure>{error}</Failure>
    </Card>
  );
}

function NewPost({ propose }: { propose: Propose }) {
  const { busy, error, run } = useAction();
  const [photo, setPhoto] = useState<File>();
  const [scheduled, setScheduled] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    void run(async () => {
      const link = field(form, 'link');
      const at = field(form, 'at');
      const fileId =
        photo && (await api<FileInfo>('POST', `/files?${new URLSearchParams({ name: photo.name, mime: photo.type }).toString()}`, photo)).id;
      await propose({
        action: 'publicar',
        message: field(form, 'message'),
        ...(link ? { link } : {}),
        ...(fileId ? { fileId } : {}),
        ...(scheduled && at ? { publishAt: new Date(at).toISOString() } : {}),
      });
      element.reset();
      setPhoto(undefined);
      setScheduled(false);
    });
  }
  return (
    <Card title="Nueva publicación">
      <form onSubmit={submit} className="space-y-4">
        <Textarea label="Texto" name="message" maxLength={5000} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label="Foto (opcional)" type="file" accept="image/jpeg,image/png" onChange={(e) => setPhoto(e.target.files?.[0])} hint="JPG o PNG, hasta 5 MB." />
          <Input label="Enlace (opcional)" name="link" type="url" placeholder="https://" disabled={!!photo} hint="Facebook no admite foto y enlace a la vez." />
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={scheduled} onChange={(e) => setScheduled(e.target.checked)} />
          Programar para más tarde
        </label>
        {scheduled && (
          <Input
            label="Fecha y hora"
            name="at"
            type="datetime-local"
            required
            hint={`Hora de este dispositivo (${Intl.DateTimeFormat().resolvedOptions().timeZone}). Hay que aprobarla antes; al llegar la hora se vuelve a comprobar todo.`}
          />
        )}
        <Failure>{error}</Failure>
        <Button type="submit" disabled={busy}>
          Enviar a aprobación
        </Button>
      </form>
    </Card>
  );
}

function Post({ post: p, propose }: { post: PagePost; propose: Propose }) {
  const [editing, setEditing] = useState(false);
  const [broken, setBroken] = useState(false);
  const { busy, error, run } = useAction();
  const replies = (id: string | null) => p.comments.filter((c) => c.parentId === id);
  return (
    <article aria-label={p.message ?? 'Publicación sin texto'} className="rounded-lg border border-slate-200 bg-white p-4 text-sm">
      <p className="text-xs text-slate-600">
        {when(p.publishedAt)}
        {p.permalink && (
          <>
            {' · '}
            <a href={p.permalink} target="_blank" rel="noreferrer" className="text-marca underline">
              Ver en Facebook
            </a>
          </>
        )}
      </p>
      {p.message && <p className="mt-2 break-words whitespace-pre-wrap">{p.message}</p>}
      {p.imageUrl && !broken && (
        // eslint-disable-next-line @next/next/no-img-element -- la sirve Meta
        <img src={p.imageUrl} alt="" loading="lazy" className="mt-2 max-h-64 rounded" onError={() => setBroken(true)} />
      )}
      {editing ? (
        <Write
          label="Texto nuevo"
          initial={p.message ?? ''}
          onClose={() => setEditing(false)}
          onSend={(message) => propose({ action: 'editar', postId: p.id, message })}
        />
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {p.editable && (
            <Button tone="plain" onClick={() => setEditing(true)}>
              Cambiar el texto
            </Button>
          )}
          <Button tone="plain" disabled={busy} onClick={() => void run(() => propose({ action: 'borrar', postId: p.id }))}>
            Proponer borrarla
          </Button>
          {!p.editable && <span className="text-xs text-slate-600">Creada fuera de Nexus: el texto solo se cambia en Facebook.</span>}
        </div>
      )}
      <Failure>{error}</Failure>
      {p.comments.length > 0 && (
        <ul aria-label="Comentarios" className="mt-4 space-y-3 border-t border-slate-200 pt-3">
          {replies(null).map((c) => (
            <li key={c.id}>
              <Comment comment={c} propose={propose} />
              <ul className="mt-2 ml-5 space-y-2 border-l-2 border-slate-200 pl-3 empty:hidden">
                {replies(c.id).map((r) => (
                  <li key={r.id}>
                    <Comment comment={r} propose={propose} />
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

function Comment({ comment: c, propose }: { comment: PageComment; propose: Propose }) {
  const [answering, setAnswering] = useState(false);
  return (
    <div>
      <p className="text-xs text-slate-600">
        <strong>{c.fromPage ? 'La página' : (c.authorName ?? 'Alguien en Facebook')}</strong> · {when(c.at)}
      </p>
      <p className="break-words whitespace-pre-wrap">{c.message ?? 'Comentario sin texto'}</p>
      {answering ? (
        <Write
          label="Respuesta pública"
          initial=""
          onClose={() => setAnswering(false)}
          onSend={(message) => propose({ action: 'responder', commentId: c.id, message })}
        />
      ) : (
        !c.fromPage && (
          <button type="button" className="text-xs text-marca underline" onClick={() => setAnswering(true)}>
            Responder
          </button>
        )
      )}
    </div>
  );
}

function Write(props: { label: string; initial: string; onClose: () => void; onSend: (message: string) => Promise<void> }) {
  const { label, initial, onClose, onSend } = props;
  const { busy, error, run } = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = field(new FormData(event.currentTarget), 'message');
    void run(() => onSend(message)).then((ok) => ok && onClose());
  }
  return (
    <form onSubmit={submit} className="mt-3 space-y-2">
      <Textarea label={label} name="message" defaultValue={initial} maxLength={5000} required autoFocus />
      <Failure>{error}</Failure>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          Enviar a aprobación
        </Button>
        <Button tone="plain" onClick={onClose}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}

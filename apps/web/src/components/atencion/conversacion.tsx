'use client';

import { CHANNELS, type Channel, type Conversation, type Message, type Proposal } from '@nexus/contracts';
import Link from 'next/link';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { OpportunityLinks } from '@/components/crm/oportunidad';
import { AiStrip } from '@/components/ia/conversacion';
import { AiMark, Basis } from '@/components/ia/fuentes';
import { Button, ChannelChip, Dialog, Failure, when } from '@/components/ui';
import { api, messageOf, useAction, useResource } from '@/lib/api';
import { dayTitle, windowOf } from '@/lib/format';
import { useLive, useNow } from '@/lib/live';
import { useUser } from '@/lib/user';
import { ContactCard } from './ficha';
import { MessageItem, type MessageActions } from './mensaje';
import { Composer } from './redactor';

const PAGE = 50;

export function ConversationView({ id, onBack }: { id: string; onBack: () => void }) {
  const { data: c, error, reload } = useResource<Conversation>(`/conversations/${id}`, 30_000);
  const { data: drafts, reload: reloadDrafts } = useResource<Proposal[]>(`/conversations/${id}/drafts`);
  const { messages, error: messagesError, refresh, older, loadOlder } = useMessages(id);
  const [text, setText] = useState('');
  const [replyTo, setReplyTo] = useState<Message>();
  const [showCard, setShowCard] = useState(false);
  const action = useAction();

  const reloadAll = useCallback(() => {
    void reload();
    void reloadDrafts();
    void refresh();
  }, [reload, reloadDrafts, refresh]);
  useLive((changed) => {
    if (changed === null || changed === id) reloadAll();
  });

  // Tener la conversación delante es leerla; con la pestaña oculta, no.
  const unread = c?.unreadCount ?? 0;
  useEffect(() => {
    if (!unread) return;
    const read = () => {
      if (document.visibilityState === 'visible') void api('POST', `/conversations/${id}/read`).catch(() => {});
    };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [id, unread]);

  if (!c) {
    return (
      <div className="p-4">
        {error ? <Failure>{error}</Failure> : <p role="status">Cargando…</p>}
        <Button tone="plain" className="mt-3" onClick={onBack}>
          Volver a la lista
        </Button>
      </div>
    );
  }

  const seenSeq = Math.max(0, ...(messages ?? []).map((m) => m.seq));
  const actions: MessageActions = {
    reply: setReplyTo,
    rewrite: setText,
    react: (m, emoji) =>
      void action.run(() =>
        api('POST', `/conversations/${id}/messages`, { id: crypto.randomUUID(), seenSeq, message: { type: 'reaction', messageId: m.id, emoji } }),
      ),
    resolve: (m, result) =>
      void action.run(async () => {
        await api('POST', `/proposals/${m.proposalId}/resolve`, { result, note: 'Comprobado desde la conversación' });
        reloadAll();
      }),
  };

  return (
    <div className="flex h-full min-h-0">
      <section aria-label={`Conversación con ${c.contact.name}`} className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        <Header conversation={c} onBack={onBack} onChange={reloadAll} onCard={() => setShowCard(!showCard)} />
        <AiStrip id={id} />
        <Failure>{action.error ?? messagesError}</Failure>
        <Thread channel={c.channel} messages={messages} older={older} loadOlder={loadOlder} actions={actions} />
        {drafts?.map((d) => (
          <Draft
            key={d.id}
            draft={d}
            onChange={reloadAll}
            onEdit={(draft) => {
              setText(draft);
              reloadAll();
            }}
          />
        ))}
        <Composer
          conversation={c}
          seenSeq={seenSeq}
          text={text}
          setText={setText}
          replyTo={replyTo}
          clearReply={() => setReplyTo(undefined)}
          onSent={reloadAll}
        />
      </section>
      {showCard && (
        <Dialog title={c.contact.name} onClose={() => setShowCard(false)}>
          <ContactCard key={c.contact.merge?.id} contact={c.contact} onChange={() => void reload()} />
        </Dialog>
      )}
    </div>
  );
}

/** Las páginas antiguas se conservan; al refrescar solo cambia la más reciente. */
function useMessages(id: string) {
  const [messages, setMessages] = useState<Message[]>();
  const [older, setOlder] = useState(false);
  const [error, setError] = useState<string>();
  const turn = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const page = await api<Message[]>('GET', `/conversations/${id}/messages`);
      if (mine !== turn.current) return;
      setError(undefined);
      setMessages((before) => {
        if (!before) setOlder(page.length === PAGE);
        const fresh = new Set(page.map((m) => m.id));
        return [...(before ?? []).filter((m) => !fresh.has(m.id)), ...page].sort(
          (a, b) => a.sentAt.localeCompare(b.sentAt) || a.seq - b.seq,
        );
      });
    } catch (e) {
      if (mine === turn.current) setError(messageOf(e));
    }
  }, [id]);
  useEffect(() => {
    const first = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(first);
  }, [refresh]);

  const loadOlder = async () => {
    const first = messages?.[0];
    if (!first) return;
    try {
      const page = await api<Message[]>('GET', `/conversations/${id}/messages?before=${first.id}`);
      setOlder(page.length === PAGE);
      setMessages((now) => [...page, ...(now ?? []).filter((m) => !page.some((p) => p.id === m.id))]);
    } catch (e) {
      setError(messageOf(e));
    }
  };
  return { messages, error, refresh, older, loadOlder };
}

function Thread(props: { channel: Channel; messages: Message[] | undefined; older: boolean; loadOlder: () => Promise<void>; actions: MessageActions }) {
  const { channel, messages, older, loadOlder, actions } = props;
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const last = messages?.at(-1)?.id;
  // Baja con lo nuevo solo si la persona ya estaba al final.
  useLayoutEffect(() => {
    if (box.current && atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [last, messages?.length]);

  return (
    <div
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget;
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
      role="log"
      aria-label="Mensajes"
      className="min-h-44 flex-1 space-y-2 overflow-y-auto bg-slate-100 p-4"
    >
      {!messages && <p role="status">Cargando…</p>}
      {older && (
        <div className="text-center">
          <Button
            tone="plain"
            onClick={() => {
              const el = box.current!;
              const fromEnd = el.scrollHeight - el.scrollTop;
              // Mantiene a la vista lo que se estaba leyendo.
              void loadOlder().then(() => requestAnimationFrame(() => (el.scrollTop = el.scrollHeight - fromEnd)));
            }}
          >
            Ver mensajes anteriores
          </Button>
        </div>
      )}
      {messages?.map((m, i) => {
        const day = dayTitle(m.sentAt);
        const previous = messages[i - 1];
        return (
          <div key={m.id} className="space-y-2">
            {(!previous || dayTitle(previous.sentAt) !== day) && <p className="text-center text-xs text-slate-600 first-letter:uppercase">{day}</p>}
            <MessageItem message={m} channel={channel} actions={actions} />
          </div>
        );
      })}
    </div>
  );
}

function Header(props: { conversation: Conversation; onBack: () => void; onChange: () => void; onCard: () => void }) {
  const { conversation: c, onBack, onChange, onCard } = props;
  const user = useUser();
  const { data: team } = useResource<Array<{ id: string; name: string }>>('/conversations/team');
  const { busy, error, run } = useAction();
  const now = useNow();
  const window = windowOf(c, now);
  const allowed =
    window.state === 'open' ? `Texto libre durante ${window.left}`
    : window.state === 'extended' ? `Solo respuesta personal, durante ${window.left}`
    : c.channel === 'whatsapp' ? 'Solo plantillas' : 'A la espera de que escriba';
  const act = (work: () => Promise<unknown>) =>
    void run(async () => {
      try {
        await work();
      } finally {
        onChange();
      }
    });
  const assign = (to: string | null) => act(() => api('POST', `/conversations/${c.id}/assign`, { from: c.assignedTo?.id ?? null, to }));
  const patch = (body: object) => act(() => api('PATCH', `/conversations/${c.id}`, body));
  const people = team ?? (c.assignedTo ? [c.assignedTo] : []);

  return (
    <header className="space-y-2 border-b border-slate-200 bg-white px-4 py-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <button type="button" onClick={onBack} className="text-sm text-marca underline lg:hidden">
          Volver
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate font-semibold">{c.contact.name}</h1>
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-slate-600">
            <ChannelChip channel={c.channel} />
            <span>
              {c.contact.phone ? `+${c.contact.phone}` : 'Sin teléfono visible'} · {allowed}
            </span>
            {c.contact.consents.some((x) => x.channel === c.channel && !x.granted) && (
              <span className="rounded-full bg-red-100 px-2 py-0.5 font-medium text-red-900">Baja de promociones</span>
            )}
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          Responsable
          <select
            value={c.assignedTo?.id ?? ''}
            disabled={busy}
            onChange={(e) => assign(e.target.value || null)}
            className="max-w-40 rounded-md border border-slate-300 bg-white px-2 py-1 text-sm"
          >
            <option value="">Nadie</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {!c.assignedTo && (
          <Button disabled={busy} onClick={() => assign(user.id)}>
            Me la quedo
          </Button>
        )}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {c.contact.conversations
          .filter((o) => o.id !== c.id)
          .map((o) => (
            <Link key={o.id} href={`/atencion?c=${o.id}`} className="font-medium text-marca underline">
              Ver su {CHANNELS[o.channel]}
            </Link>
          ))}
        <OpportunityLinks contactId={c.contact.id} from={{ conversationId: c.id }} />
        <button type="button" className="text-marca underline" onClick={onCard}>
          Ficha
        </button>
        {user.role === 'propietario' && (
          <Link href={`/ia/evaluacion?c=${c.id}`} className="text-marca underline">
            Usar para evaluar la IA
          </Link>
        )}
        <button type="button" className="text-marca underline" onClick={() => patch({ isPinned: !c.isPinned })}>
          {c.isPinned ? 'Dejar de fijar' : 'Fijar'}
        </button>
        <button type="button" className="text-marca underline" onClick={() => patch({ isMuted: !c.isMuted })}>
          {c.isMuted ? 'Quitar silencio' : 'Silenciar'}
        </button>
        <button type="button" className="text-marca underline" onClick={() => patch({ isArchived: !c.isArchived })}>
          {c.isArchived ? 'Recuperar' : 'Archivar'}
        </button>
        <button
          type="button"
          className="text-marca underline"
          onClick={() => {
            onBack();
            act(() => api('POST', `/conversations/${c.id}/unread`));
          }}
        >
          Marcar como no leída
        </button>
      </div>
      <Failure>{error}</Failure>
    </header>
  );
}

function Draft({ draft: d, onChange, onEdit }: { draft: Proposal; onChange: () => void; onEdit: (text: string) => void }) {
  const { busy, error, run } = useAction();
  const text = (d.payload.message as { text?: string } | undefined)?.text ?? d.summary;
  const act = (work: () => Promise<unknown>, done: () => void = onChange) => void run(async () => {
    await work();
    done();
  });
  return (
    <section aria-label="Borrador por aprobar" className="border-t border-amber-300 bg-amber-50 p-3 text-sm">
      <p className="text-xs text-amber-950">
        {d.origin === 'ai' && <AiMark />} Borrador preparado por {d.origin === 'ai' ? 'la inteligencia artificial' : d.summary}. No se ha enviado. Caduca: {when(d.expiresAt)}
      </p>
      <p className="my-2 max-h-32 overflow-y-auto whitespace-pre-wrap">{text}</p>
      {d.basis && (
        <div className="mb-2 max-h-40 overflow-y-auto">
          <Basis basis={d.basis} />
        </div>
      )}
      <Failure>{error}</Failure>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => act(() => api('POST', `/proposals/${d.id}/approve`, { payloadHash: d.payloadHash }))}>
          Aprobar y enviar
        </Button>
        <Button tone="plain" disabled={busy} onClick={() => act(() => api('POST', `/proposals/${d.id}/cancel`), () => onEdit(text))}>
          Editar
        </Button>
        <Button tone="plain" disabled={busy} onClick={() => act(() => api('POST', `/proposals/${d.id}/reject`, { reason: 'Descartado desde la conversación' }))}>
          Descartar
        </Button>
      </div>
    </section>
  );
}

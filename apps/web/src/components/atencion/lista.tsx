'use client';

import { CHANNELS, type Conversation, type Label } from '@nexus/contracts';
import { useSearchParams } from 'next/navigation';
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { Button, Dialog, ChannelChip, Failure, Input, LabelChip } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { shortDate, typeName } from '@/lib/format';
import { useLive } from '@/lib/live';
import { announce, setSound, soundOn } from './avisos';

const FILTERS = [
  { id: '', label: 'Todas' },
  { id: 'unread=true', label: 'Sin leer' },
  { id: 'mine=true', label: 'Mías' },
  { id: 'archived=true', label: 'Archivadas' },
];

export function ConversationList({ selected, onSelect }: { selected: string | null; onSelect: (id: string) => void }) {
  const unread = useSearchParams().get('ver') === 'sin-leer';
  const [filter, setFilter] = useState(unread ? 'unread=true' : '');
  const [labelId, setLabelId] = useState('');
  const [channel, setChannel] = useState('');
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [opening, setOpening] = useState(false);
  const { data: labels } = useResource<Label[]>('/labels');
  const query = [filter, channel && `channel=${channel}`, labelId && `labelId=${labelId}`, search && `q=${encodeURIComponent(search)}`].filter(Boolean).join('&');
  const { data, error, reload } = useResource<Conversation[]>(`/conversations?${query}`, 30_000);
  useLive(() => void reload());

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 250);
    return () => clearTimeout(timer);
  }, [typed]);

  // Compara con la lista anterior del mismo filtro para avisar solo de lo nuevo.
  const previous = useRef<{ query: string; list: Conversation[] }>(undefined);
  const notice = useEffectEvent((list: Conversation[]) => {
    if (previous.current?.query === query) announce(previous.current.list, list, selected);
    previous.current = { query, list };
  });
  useEffect(() => {
    if (data) notice(data);
  }, [data]);

  return (
    <section aria-label="Lista de conversaciones" className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-slate-200 p-3">
        <div className="flex gap-2">
          <input
            type="search"
            aria-label="Buscar por nombre, teléfono o mensaje"
            placeholder="Buscar"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="min-w-0 flex-1 rounded-md border border-slate-300 px-3 py-2 text-base sm:text-sm"
          />
          <Button onClick={() => setOpening(true)} aria-label="Nueva conversación">
            Nueva
          </Button>
        </div>
        <div className="flex flex-wrap gap-1">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className="rounded-full px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 aria-pressed:bg-marca aria-pressed:text-white"
            >
              {f.label}
            </button>
          ))}
          <select
            aria-label="Filtrar por canal"
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
            className="max-w-36 rounded-full border border-slate-300 bg-white px-2 py-1 text-xs"
          >
            <option value="">Canal</option>
            {Object.entries(CHANNELS).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="Filtrar por etiqueta"
            value={labelId}
            onChange={(e) => setLabelId(e.target.value)}
            className="max-w-36 rounded-full border border-slate-300 bg-white px-2 py-1 text-xs"
          >
            <option value="">Etiqueta</option>
            {labels?.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <Failure>{error}</Failure>
        {!data && !error && <p role="status" className="p-4 text-sm">Cargando…</p>}
        {data?.length === 0 && <p className="p-4 text-sm text-slate-600">No hay conversaciones que mostrar.</p>}
        <ul>
          {data?.map((c) => (
            <li key={c.id}>
              <Row conversation={c} current={c.id === selected} onSelect={() => onSelect(c.id)} />
            </li>
          ))}
        </ul>
      </div>
      <Alerts />
      {opening && (
        <NewConversation
          onClose={() => setOpening(false)}
          onOpened={(id) => {
            setOpening(false);
            onSelect(id);
          }}
        />
      )}
    </section>
  );
}

function Row({ conversation: c, current, onSelect }: { conversation: Conversation; current: boolean; onSelect: () => void }) {
  const last = c.lastMessage;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={current || undefined}
      className="block w-full border-b border-slate-100 px-3 py-3 text-left hover:bg-slate-50 aria-[current=true]:bg-blue-50"
    >
      <span className="flex items-baseline justify-between gap-2">
        <span className={`truncate text-sm ${c.unreadCount ? 'font-semibold' : 'font-medium'}`}>{c.contact.name}</span>
        <span className="shrink-0 text-xs text-slate-600">{c.lastMessageAt && shortDate(c.lastMessageAt)}</span>
      </span>
      <span className="mt-0.5 flex items-center justify-between gap-2">
        <span className="truncate text-sm text-slate-600">
          {last ? `${last.direction === 'out' ? 'Nosotros: ' : ''}${last.body ?? typeName(last.type)}` : 'Sin mensajes'}
        </span>
        {c.unreadCount > 0 && (
          <span className="shrink-0 rounded-full bg-marca px-2 py-0.5 text-xs font-medium text-white">
            {c.unreadCount}
            <span className="sr-only"> sin leer</span>
          </span>
        )}
      </span>
      <span className="mt-1 flex flex-wrap items-center gap-1 text-xs text-slate-600">
        <ChannelChip channel={c.channel} />
        {c.pendingDrafts > 0 && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-900">Borrador por aprobar</span>}
        <span>{c.assignedTo ? c.assignedTo.name : 'Sin responsable'}</span>
        {c.isPinned && <span>· Fijada</span>}
        {c.isMuted && <span>· Silenciada</span>}
        {c.contact.isBlocked && <span className="text-red-800">· Bloqueado</span>}
        {c.contact.labels.map((l) => (
          <LabelChip key={l.id} label={l} />
        ))}
      </span>
    </button>
  );
}

function NewConversation({ onClose, onOpened }: { onClose: () => void; onOpened: (id: string) => void }) {
  const { busy, error, run } = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const c = await api<Conversation>('POST', '/conversations', { phone: field(form, 'phone'), name: field(form, 'name') || undefined });
      onOpened(c.id);
    });
  }
  return (
    <Dialog title="Nueva conversación de WhatsApp" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Input label="Teléfono" name="phone" type="tel" hint="Con prefijo de país, p. ej. +57 300 000 0000" required autoFocus />
        <Input label="Nombre (opcional)" name="name" maxLength={120} />
        <p className="text-sm text-slate-600">
          En Messenger siempre empieza el cliente. En WhatsApp, si no te ha escrito en las últimas 24 h, el primer mensaje tiene que ser una plantilla. Escribe solo a quien te haya dado permiso.
        </p>
        <Failure>{error}</Failure>
        <Button type="submit" disabled={busy}>
          Abrir
        </Button>
      </form>
    </Dialog>
  );
}

function Alerts() {
  const [sound, updateSound] = useState(soundOn);
  const [permission, setPermission] = useState(() => ('Notification' in window ? Notification.permission : 'denied'));
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-slate-200 px-3 py-2 text-xs">
      <label className="flex items-center gap-1.5">
        <input
          type="checkbox"
          checked={sound}
          onChange={(e) => {
            setSound(e.target.checked);
            updateSound(e.target.checked);
          }}
        />
        Sonido
      </label>
      {permission === 'default' && (
        <button type="button" className="text-marca underline" onClick={() => void Notification.requestPermission().then(setPermission)}>
          Activar avisos de escritorio
        </button>
      )}
    </div>
  );
}

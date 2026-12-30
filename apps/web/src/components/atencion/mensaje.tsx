'use client';

import { CHANNELS, type Channel, type FileInfo, type Message, type MessageStatus } from '@nexus/contracts';
import { useState } from 'react';
import { bytes, clock, typeName } from '@/lib/format';

const STATUS: Record<MessageStatus, [symbol: string, label: string]> = {
  received: ['', ''],
  queued: ['◷', 'En cola'],
  sending: ['◷', 'Saliendo'],
  sent: ['✓', 'Enviado'],
  delivered: ['✓✓', 'Entregado'],
  read: ['✓✓', 'Leído'],
  failed: ['!', 'No enviado'],
  unknown: ['?', 'Sin confirmar'],
  cancelled: ['×', 'Retirado antes de salir'],
};
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

export interface MessageActions {
  reply: (m: Message) => void;
  react: (m: Message, emoji: string) => void;
  rewrite: (text: string) => void;
  resolve: (m: Message, result: 'executed' | 'failed') => void;
}

export function MessageItem({ message: m, channel, actions }: { message: Message; channel: Channel; actions: MessageActions }) {
  const [picking, setPicking] = useState(false);
  if (m.type === 'system') return <p className="mx-auto max-w-md rounded-md bg-slate-200 px-3 py-1 text-center text-xs">{m.body}</p>;

  const out = m.direction === 'out';
  const author = m.authorName ?? (m.isExternal ? 'Desde Facebook' : null);
  const [symbol, label] = STATUS[m.status];
  const reactions = [m.customerReaction, m.ownReaction].filter(Boolean);
  return (
    <div className={`flex flex-col ${out ? 'items-end' : 'items-start'}`}>
      <article
        aria-label={out ? `Mensaje de ${author ?? 'el equipo'}` : 'Mensaje del cliente'}
        className={`max-w-[85%] rounded-lg px-3 py-2 text-sm sm:max-w-[70%] ${out ? 'bg-blue-100' : 'border border-slate-200 bg-white'}`}
      >
        {m.quoted && (
          <blockquote className="mb-1 truncate border-l-4 border-slate-400 bg-black/5 px-2 py-1 text-xs">
            {m.quoted.body ?? typeName(m.quoted.type)}
          </blockquote>
        )}
        {m.file && <Attachment file={m.file} type={m.type} />}
        <Special message={m} />
        {m.body && <p className="break-words whitespace-pre-wrap">{m.body}</p>}
        {m.type === 'unsupported' && <p className="text-slate-600 italic">{typeName(m.type)}</p>}
        <p className="mt-1 flex flex-wrap justify-end gap-x-2 text-xs text-slate-600">
          {out && author && <span>{author}</span>}
          <time dateTime={m.sentAt}>{clock(m.sentAt)}</time>
          {out && (
            <span className={m.status === 'read' ? 'font-semibold text-marca' : m.status === 'failed' || m.status === 'unknown' ? 'font-semibold text-red-800' : ''}>
              <span aria-hidden>{symbol}</span> <span className={['sent', 'delivered', 'read'].includes(m.status) ? 'sr-only' : ''}>{label}</span>
            </span>
          )}
        </p>
        {m.error && <p className="mt-1 text-xs text-red-800">{m.error}</p>}
        {m.status === 'unknown' && (
          <div className="mt-2 space-y-1 text-xs">
            <p>Se cortó la conexión y no se sabe si llegó. No se reenvía solo. Compruébalo con el cliente o en {CHANNELS[channel]}:</p>
            <button type="button" className="mr-3 text-marca underline" onClick={() => actions.resolve(m, 'executed')}>
              Sí llegó
            </button>
            <button type="button" className="text-marca underline" onClick={() => actions.resolve(m, 'failed')}>
              No llegó
            </button>
          </div>
        )}
      </article>
      <div className="mt-0.5 flex items-center gap-3 px-1 text-xs text-slate-600">
        {reactions.length > 0 && <span aria-label="Reacciones">{reactions.join(' ')}</span>}
        {m.addressable && (
          <>
            <button type="button" className="hover:underline" onClick={() => actions.reply(m)}>
              Responder
            </button>
            <button type="button" className="hover:underline" aria-expanded={picking} onClick={() => setPicking(!picking)}>
              Reaccionar
            </button>
          </>
        )}
        {(m.status === 'failed' || m.status === 'cancelled') && m.type === 'text' && m.body && (
          <button type="button" className="hover:underline" onClick={() => actions.rewrite(m.body!)}>
            Volver a escribirlo
          </button>
        )}
        {picking &&
          REACTIONS.map((e) => (
            <button
              key={e}
              type="button"
              aria-label={m.ownReaction === e ? `Quitar ${e}` : `Reaccionar con ${e}`}
              className={`rounded p-1 text-base hover:bg-slate-200 ${m.ownReaction === e ? 'bg-slate-200' : ''}`}
              onClick={() => {
                setPicking(false);
                actions.react(m, m.ownReaction === e ? '' : e);
              }}
            >
              {e}
            </button>
          ))}
      </div>
    </div>
  );
}

/** Lo que el servidor sirve como descarga (HTML, SVG, PDF…) nunca se incrusta. */
const IMAGES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

function Attachment({ file, type }: { file: FileInfo; type: string }) {
  const src = `/api/files/${file.id}`;
  const name = file.name ?? typeName(type);
  if (file.state === 'pending') return <p className="py-3 text-slate-600">Descargando {typeName(type).toLowerCase()}…</p>;
  if (file.state === 'error') return <p className="py-3 text-slate-600">No se pudo descargar: {typeName(type).toLowerCase()}</p>;
  if (IMAGES.includes(file.mime)) {
    return (
      <a href={src} target="_blank" rel="noreferrer">
        {/* Se sirve con los permisos de la conversación: el optimizador de imágenes no los tiene. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt={type === 'sticker' ? 'Sticker' : 'Foto adjunta'} loading="lazy" className={type === 'sticker' ? 'max-h-36' : 'max-h-72 rounded'} />
      </a>
    );
  }
  if (file.mime.startsWith('video/')) return <video src={src} controls preload="metadata" className="max-h-72 w-full rounded" />;
  if (file.mime.startsWith('audio/')) return <audio src={src} controls preload="metadata" className="w-64 max-w-full" />;
  return (
    <a href={`${src}?download`} className="block rounded bg-black/5 px-3 py-2 text-marca underline">
      {name} <span className="text-xs text-slate-600">{bytes(file.size)}</span>
    </a>
  );
}

function Special({ message: m }: { message: Message }) {
  const p = m.payload as Record<string, unknown> | null;
  if (!p) return null;
  if (m.type === 'location') {
    return (
      <a href={`https://www.google.com/maps?q=${Number(p.latitude)},${Number(p.longitude)}`} target="_blank" rel="noreferrer" className="text-marca underline">
        Ver ubicación en el mapa
      </a>
    );
  }
  if (m.type === 'contacts' && Array.isArray(p)) {
    const people = p as Array<{ name?: { formatted_name?: string }; phones?: Array<{ phone?: string }> }>;
    return people.map((c, i) => (
      <p key={i}>
        Contacto: {c.name?.formatted_name} {c.phones?.map((t) => t.phone).join(', ')}
      </p>
    ));
  }
  if (m.type === 'order' && Array.isArray(p.product_items)) {
    const items = p.product_items as Array<{ product_retailer_id?: string; quantity?: number; item_price?: number; currency?: string }>;
    const total = items.reduce((sum, i) => sum + (i.item_price ?? 0) * (i.quantity ?? 0), 0);
    return (
      <div>
        <p className="font-medium">Pedido del catálogo</p>
        <ul>
          {items.map((i, n) => (
            <li key={n}>
              {i.quantity} × {i.product_retailer_id} · {i.item_price} {i.currency}
            </li>
          ))}
        </ul>
        {total > 0 && (
          <p className="font-medium">
            Total: {total.toFixed(2)} {items[0]?.currency}
          </p>
        )}
      </div>
    );
  }
  if (m.type === 'products' || m.type === 'template') {
    return <p className="text-xs font-medium text-slate-600">{typeName(m.type)}{m.type === 'products' && typeof p.preview === 'string' && p.preview !== m.body && `: ${p.preview}`}</p>;
  }
  return null;
}

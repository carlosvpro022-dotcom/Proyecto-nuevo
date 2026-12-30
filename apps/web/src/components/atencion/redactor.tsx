'use client';

import { CHANNELS, mediaKind, MESSENGER_MAX_BYTES, MESSENGER_MAX_TEXT, type Channel, type Conversation, type FileInfo, type Message, type OutgoingMessage } from '@nexus/contracts';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Dialog, Failure, Input } from '@/components/ui';
import { api, ApiError, useAction } from '@/lib/api';
import { bytes, typeName, windowOf } from '@/lib/format';
import { useNow } from '@/lib/live';
import { LocationPicker, ProductPicker, TemplatePicker } from './selectores';

const EMOJIS =
  '😀 😂 🙂 😉 😍 😘 😎 🤔 😐 😴 😭 😡 👍 👎 👌 🙏 👏 💪 ❤️ 💔 🔥 ✨ 🎉 ✅ ❌ ⚠️ 📎 📞 📍 ⏰ 💰 🛒 📦 🚚 🙌 🤝'.split(' ');
const TOOL = 'rounded-md px-2 py-1 text-sm text-slate-700 hover:bg-slate-100 aria-expanded:bg-slate-200';

export interface ComposerProps {
  conversation: Conversation;
  /** Último mensaje a la vista: el servidor avisa si alguien ha respondido después. */
  seenSeq: number;
  text: string;
  setText: (text: string) => void;
  replyTo: Message | undefined;
  clearReply: () => void;
  onSent: () => void;
}

export function Composer({ conversation: c, seenSeq, text, setText, replyTo, clearReply, onSent }: ComposerProps) {
  const [open, setOpen] = useState<'emoji' | 'template' | 'products' | 'location'>();
  const [file, setFile] = useState<File>();
  const [collision, setCollision] = useState<{ warning: string; retry: () => void }>();
  const { busy, error, run } = useAction();
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const now = useNow();
  // Crece con el texto, hasta el máximo que marca su clase.
  useEffect(() => {
    if (!area.current) return;
    area.current.style.height = 'auto';
    area.current.style.height = `${area.current.scrollHeight}px`;
  }, [text]);

  const { state } = windowOf(c, now);
  const windowOpen = state !== 'closed';
  const whatsapp = c.channel === 'whatsapp';

  /** El identificador nace aquí: si la red falla y se repite, no sale dos veces. */
  async function deliver(message: OutgoingMessage, done: () => void, id: string = crypto.randomUUID(), force = false): Promise<boolean> {
    setCollision(undefined);
    let warned = false;
    const ok = await run(async () => {
      try {
        await api('POST', `/conversations/${c.id}/messages`, { id, seenSeq, force, message });
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'collision') throw e;
        warned = true;
        setCollision({ warning: e.message, retry: () => void deliver(message, done, id, true) });
      }
    });
    if (ok && !warned) {
      done();
      setOpen(undefined);
    }
    onSent();
    return ok && !warned;
  }
  const quote = replyTo ? { replyTo: replyTo.id } : {};
  const sendText = () => {
    if (text.trim()) {
      void deliver({ type: 'text', text, ...quote }, () => {
        setText('');
        clearReply();
      });
    }
  };

  if (c.contact.isBlocked) return <p className="border-t border-slate-200 bg-white p-4 text-sm">Contacto bloqueado: no se le puede escribir.</p>;
  const pickerProps = { busy, error, onClose: () => setOpen(undefined) };
  return (
    <div className="border-t border-slate-200 bg-white p-3">
      {collision && (
        <div role="alert" className="mb-2 flex flex-wrap items-center gap-3 rounded-md bg-amber-100 px-3 py-2 text-sm text-amber-950">
          <span className="flex-1">{collision.warning}</span>
          <Button tone="plain" onClick={() => setCollision(undefined)}>
            No enviar
          </Button>
          <Button onClick={collision.retry}>Enviar igualmente</Button>
        </div>
      )}
      {state === 'extended' && (
        <p className="mb-2 rounded-md bg-amber-100 px-3 py-2 text-sm text-amber-950">
          Han pasado más de 24 h. Meta permite contestar a mano a lo que preguntó; no se pueden mandar promociones ni ofertas.
        </p>
      )}
      {!windowOpen && !whatsapp && (
        <p className="mb-2 rounded-md bg-amber-100 px-3 py-2 text-sm text-amber-950">
          Ha pasado el plazo que da Messenger para contestar. Podrás escribirle cuando vuelva a hacerlo.
        </p>
      )}
      {!windowOpen && whatsapp && (
        <div className="mb-2 flex flex-wrap items-center gap-3 rounded-md bg-amber-100 px-3 py-2 text-sm text-amber-950">
          <span className="flex-1">Han pasado más de 24 h desde su último mensaje. WhatsApp solo permite una plantilla.</span>
          <Button onClick={() => setOpen('template')}>Elegir plantilla</Button>
        </div>
      )}
      {replyTo && (
        <div className="mb-2 flex items-center gap-3 rounded-md bg-slate-100 px-3 py-2 text-sm">
          <span className="min-w-0 flex-1 truncate">Respondes a: {replyTo.body ?? typeName(replyTo.type)}</span>
          <button type="button" onClick={clearReply} className="text-marca underline">
            Quitar
          </button>
        </div>
      )}
      {!open && !file && <Failure>{error}</Failure>}
      {open === 'emoji' && (
        <div className="mb-2 flex flex-wrap gap-1">
          {EMOJIS.map((e) => (
            <button
              key={e}
              type="button"
              className="rounded p-1 text-xl hover:bg-slate-100"
              onClick={() => {
                setText(text + e);
                area.current?.focus();
              }}
            >
              {e}
            </button>
          ))}
        </div>
      )}
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          sendText();
        }}
      >
        <textarea
          ref={area}
          rows={1}
          aria-label="Escribe un mensaje"
          placeholder={windowOpen ? 'Escribe un mensaje' : whatsapp ? 'Solo plantillas' : 'A la espera de que escriba'}
          disabled={!windowOpen}
          value={text}
          maxLength={whatsapp ? 4096 : MESSENGER_MAX_TEXT}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // `isComposing`: con acentos y otros teclados, Intro confirma el carácter.
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            sendText();
          }}
          className="max-h-40 min-w-0 flex-1 resize-none rounded-md border border-slate-300 px-3 py-2 text-base disabled:bg-slate-100 sm:text-sm"
        />
        <Button type="submit" disabled={busy || !windowOpen || !text.trim()}>
          Enviar
        </Button>
      </form>
      <div className="mt-1 flex flex-wrap gap-1">
        {windowOpen && (
          <>
            <button type="button" className={TOOL} aria-expanded={open === 'emoji'} onClick={() => setOpen(open === 'emoji' ? undefined : 'emoji')}>
              Emojis
            </button>
            <button type="button" className={TOOL} onClick={() => picker.current?.click()}>
              Archivo
            </button>
          </>
        )}
        {windowOpen && whatsapp && (
          <>
            <button type="button" className={TOOL} onClick={() => setOpen('location')}>
              Ubicación
            </button>
            <button type="button" className={TOOL} onClick={() => setOpen('products')}>
              Productos
            </button>
          </>
        )}
        {whatsapp && (
          <button type="button" className={TOOL} onClick={() => setOpen('template')}>
            Plantilla
          </button>
        )}
        <input
          ref={picker}
          type="file"
          hidden
          aria-label="Elegir archivo"
          onChange={(e) => {
            setFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      {open === 'template' && <TemplatePicker {...pickerProps} onSend={(m) => deliver(m, clearReply)} />}
      {open === 'products' && <ProductPicker {...pickerProps} onSend={(m) => deliver(m, clearReply)} />}
      {open === 'location' && <LocationPicker {...pickerProps} onSend={(m) => deliver({ ...m, ...quote }, clearReply)} />}
      {file && (
        <FileDialog
          file={file}
          channel={c.channel}
          error={error}
          onClose={() => setFile(undefined)}
          onSend={(fileId, caption) =>
            deliver({ type: 'file', fileId, ...(caption ? { caption } : {}), ...quote }, () => {
              setFile(undefined);
              clearReply();
            })
          }
        />
      )}
    </div>
  );
}

function FileDialog(props: {
  file: File;
  channel: Channel;
  error: string | undefined;
  onClose: () => void;
  onSend: (fileId: string, caption: string) => Promise<boolean>;
}) {
  const { file, channel, onClose, onSend } = props;
  const { busy, error, run } = useAction();
  const uploaded = useRef<string>(undefined);
  const mime = file.type || 'application/octet-stream';
  const { kind, maxBytes: kindMax } = mediaKind(mime);
  const maxBytes = channel === 'messenger' ? Math.min(kindMax, MESSENGER_MAX_BYTES) : kindMax;
  const tooBig = file.size > maxBytes;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const caption = new FormData(event.currentTarget).get('caption');
    void run(async () => {
      uploaded.current ??= (await api<FileInfo>('POST', `/files?${new URLSearchParams({ name: file.name, mime }).toString()}`, file)).id;
      // Si alguien acaba de responder, el aviso queda en el redactor: esta ventana lo taparía.
      if (!(await onSend(uploaded.current, typeof caption === 'string' ? caption.trim() : ''))) onClose();
    });
  }
  return (
    <Dialog title="Enviar archivo" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm break-words">
          {file.name} · {bytes(file.size)} · se enviará como {typeName(kind).toLowerCase()}
        </p>
        {tooBig && <Failure>{CHANNELS[channel]} admite hasta {bytes(maxBytes)} en este tipo de archivo.</Failure>}
        {channel === 'whatsapp' && kind !== 'audio' && kind !== 'sticker' && <Input label="Texto (opcional)" name="caption" maxLength={1024} />}
        <Failure>{error ?? props.error}</Failure>
        <Button type="submit" disabled={busy || tooBig}>
          {busy ? 'Enviando…' : 'Enviar archivo'}
        </Button>
      </form>
    </Dialog>
  );
}

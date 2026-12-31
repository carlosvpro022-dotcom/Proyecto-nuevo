'use client';

import { CHANNELS, type Channel, type Contact, type ImportResult } from '@nexus/contracts';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Button, Dialog, Failure, Input, when } from '@/components/ui';
import { api, field, useAction } from '@/lib/api';

const FROM = { equipo: 'anotado por el equipo', mensaje: 'lo escribió en el chat', whatsapp: 'lo indicó desde WhatsApp' };

/** Permiso para promociones, por canal. */
export function Consents({ contact: c, onChange }: { contact: Contact; onChange: () => void }) {
  const [asking, setAsking] = useState<Channel>();
  const { busy, error, run } = useAction();
  const channels = (Object.keys(CHANNELS) as Channel[]).filter((ch) => c.conversations.some((v) => v.channel === ch) || (ch === 'whatsapp' && c.phone));
  const record = (body: object) =>
    void run(async () => {
      await api('POST', `/contacts/${c.id}/consents`, body);
      setAsking(undefined);
      onChange();
    });
  if (!channels.length) return null;
  return (
    <section aria-label="Promociones" className="space-y-3 text-sm">
      <h3 className="font-medium text-slate-700">Promociones</h3>
      {channels.map((ch) => {
        const last = c.consents.find((x) => x.channel === ch);
        return (
          <div key={ch} className="space-y-2">
            <p>
              <strong>{CHANNELS[ch]}:</strong>{' '}
              {!last ? 'no consta su permiso' : last.granted ? 'dio su permiso' : <span className="text-red-800">se dio de baja</span>}
              {last && (
                <span className="text-slate-600">
                  {' '}
                  ({when(last.at)}, {FROM[last.source]}
                  {last.evidence && `: «${last.evidence}»`})
                </span>
              )}
            </p>
            <div className="flex flex-wrap gap-2">
              {!last?.granted && asking !== ch && (
                <Button tone="plain" onClick={() => setAsking(ch)}>
                  Anotar permiso
                </Button>
              )}
              {last?.granted !== false && (
                <Button tone="plain" disabled={busy} aria-label={`Dar de baja en ${CHANNELS[ch]}`} onClick={() => record({ channel: ch, granted: false })}>
                  Dar de baja
                </Button>
              )}
            </div>
            {asking === ch && (
              <form
                className="space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  record({ channel: ch, granted: true, evidence: field(new FormData(e.currentTarget), 'evidence') });
                }}
              >
                <Input label="¿Cómo y cuándo dio su permiso?" name="evidence" maxLength={500} required autoFocus hint="Es la prueba si alguien la pide. P. ej.: firmó el formulario el 3 de marzo." />
                <Button type="submit" disabled={busy}>
                  Guardar permiso
                </Button>
              </form>
            )}
          </div>
        );
      })}
      <Failure>{error}</Failure>
      <p className="text-xs text-slate-600">Sin permiso no se envían plantillas comerciales. Responder a lo que pregunta siempre se puede.</p>
    </section>
  );
}

/** Lo que la ley da derecho a pedir: una copia de sus datos o que se borren. */
export function PersonalData({ contact: c, onChange }: { contact: Contact; onChange: () => void }) {
  const router = useRouter();
  const [erasing, setErasing] = useState(false);
  const { busy, error, run } = useAction();
  function erase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const typed = field(new FormData(event.currentTarget), 'word');
    void run(async () => {
      if (typed.toUpperCase() !== 'BORRAR') throw new Error('Escribe BORRAR para confirmar');
      await api('DELETE', `/contacts/${c.id}`);
      onChange();
      router.push('/atencion/contactos');
    });
  }
  return (
    <section aria-label="Datos personales" className="space-y-3 border-t border-slate-200 pt-4">
      <h3 className="text-sm font-medium text-slate-700">Datos personales</h3>
      <div className="flex flex-wrap gap-2">
        <Button
          tone="plain"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await api('GET', '/auth/me'); // Renueva la sesión si hace falta: la descarga no puede.
              window.location.assign(`/api/contacts/${c.id}/export`);
            })
          }
        >
          Descargar sus datos
        </Button>
        {!erasing && (
          <Button tone="danger" onClick={() => setErasing(true)}>
            Borrar sus datos
          </Button>
        )}
      </div>
      {erasing && (
        <form onSubmit={erase} className="space-y-3 rounded-md bg-red-50 p-3">
          <p className="text-sm">
            Se borran sus mensajes, adjuntos, notas, tareas y oportunidades. Las ventas quedan en las cuentas sin su nombre. <strong>No se puede deshacer.</strong>
          </p>
          <Input label="Escribe BORRAR para confirmar" name="word" autoComplete="off" required autoFocus />
          <Button type="submit" tone="danger" disabled={busy}>
            Borrar para siempre
          </Button>
        </form>
      )}
      <Failure>{error}</Failure>
    </section>
  );
}

export function ImportDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File>();
  const [prefix, setPrefix] = useState('57');
  const [result, setResult] = useState<ImportResult>();
  const { busy, error, run } = useAction();
  const send = (apply: boolean) =>
    void run(async () => {
      setResult(undefined);
      setResult(await api<ImportResult>('POST', `/contacts/import?${new URLSearchParams({ prefix, apply: String(apply) }).toString()}`, new Blob([file!])));
      if (apply) onDone();
    });
  return (
    <Dialog title="Importar contactos" onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          send(false);
        }}
      >
        <Input
          label="Archivo CSV"
          type="file"
          accept=".csv,text/csv,text/plain"
          required
          hint="La primera fila lleva los títulos: Teléfono y, si quieres, Nombre y Notas. En Excel: Guardar como → CSV."
          onChange={(e) => (setFile(e.target.files?.[0]), setResult(undefined))}
        />
        <Input
          label="Prefijo de país"
          value={prefix}
          inputMode="numeric"
          maxLength={3}
          required
          onChange={(e) => (setPrefix(e.target.value.trim()), setResult(undefined))}
          hint="Se pone a los teléfonos que no lo traen."
        />
        {!result && (
          <Button type="submit" disabled={busy || !file}>
            Comprobar
          </Button>
        )}
        <Failure>{error}</Failure>
      </form>
      {result && (
        <div role="status" className="mt-4 space-y-3 text-sm">
          <p>
            {result.applied ? 'Importados' : 'Se crearían'}: <strong>{result.created}</strong> · Ya existían y no se tocan: {result.existing} · Repetidos en el
            archivo: {result.repeated} · Con errores: {result.invalidCount}
          </p>
          {result.invalid.length > 0 && (
            <ul className="max-h-40 overflow-y-auto rounded-md bg-slate-50 p-3">
              {result.invalid.map((i) => (
                <li key={i.line}>
                  Línea {i.line}: {i.reason}
                </li>
              ))}
              {result.invalidCount > result.invalid.length && <li>… y {result.invalidCount - result.invalid.length} más</li>}
            </ul>
          )}
          <p className="text-slate-600">Importar no da permiso para enviarles promociones: se anota en cada ficha.</p>
          {!result.applied && result.created > 0 && (
            <Button disabled={busy} onClick={() => send(true)}>
              Importar {result.created}
            </Button>
          )}
        </div>
      )}
    </Dialog>
  );
}

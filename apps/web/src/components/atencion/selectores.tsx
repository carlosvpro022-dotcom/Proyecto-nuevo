'use client';

import { renderTemplate, templateFields, type OutgoingMessage, type Template, type WhatsAppLibrary } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { Button, Dialog, Failure, Input, Textarea, when } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';

type Send = (message: OutgoingMessage) => Promise<boolean>;
interface PickerProps {
  busy: boolean;
  error: string | undefined;
  onSend: Send;
  onClose: () => void;
}

function useLibrary() {
  // Se relee para recoger lo que traiga una actualización en curso.
  const { data, error } = useResource<WhatsAppLibrary>('/whatsapp', 5_000);
  const action = useAction();
  return { data, error: error ?? action.error, sync: () => action.run(() => api('POST', '/whatsapp/sync')) };
}
function Freshness({ library, sync }: { library: WhatsAppLibrary; sync: () => void }) {
  return (
    <p className="text-xs text-slate-600">
      {library.syncedAt ? `Actualizado: ${when(library.syncedAt)}. ` : 'Aún no se ha leído WhatsApp. '}
      <button type="button" onClick={sync} className="text-marca underline">
        Actualizar
      </button>
    </p>
  );
}

export function TemplatePicker({ busy, error, onSend, onClose }: PickerProps) {
  const { data, error: loadError, sync } = useLibrary();
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<Template>();
  const [values, setValues] = useState<{ header: string[]; body: string[] }>({ header: [], body: [] });
  const fields = chosen && templateFields(chosen);

  function choose(t: Template) {
    const f = templateFields(t);
    setChosen(t);
    setValues({ header: Array<string>(f.header).fill(''), body: Array<string>(f.body).fill('') });
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (chosen) void onSend({ type: 'template', name: chosen.name, language: chosen.language, ...values });
  }

  return (
    <Dialog title="Enviar plantilla" onClose={onClose}>
      <Failure>{loadError}</Failure>
      {chosen && fields ? (
        <form onSubmit={submit} className="space-y-4">
          <p className="font-medium">{chosen.name}</p>
          {(['header', 'body'] as const).map((where) =>
            values[where].map((value, i) => (
              <Input
                key={`${where}-${i}`}
                label={`${where === 'header' ? 'Cabecera' : 'Texto'}: hueco ${i + 1}`}
                value={value}
                required
                maxLength={1024}
                onChange={(e) => setValues({ ...values, [where]: values[where].map((v, n) => (n === i ? e.target.value : v)) })}
              />
            )),
          )}
          <p className="rounded-md bg-slate-100 p-3 text-sm whitespace-pre-wrap">
            {renderTemplate(
              chosen,
              values.header.map((v, i) => v || `{{${i + 1}}}`),
              values.body.map((v, i) => v || `{{${i + 1}}}`),
            )}
          </p>
          <Failure>{error}</Failure>
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>
              Enviar plantilla
            </Button>
            <Button tone="plain" onClick={() => setChosen(undefined)}>
              Elegir otra
            </Button>
          </div>
        </form>
      ) : (
        data && (
          <div className="space-y-3">
            <Input label="Buscar plantilla" value={search} onChange={(e) => setSearch(e.target.value)} />
            {data.templates.length === 0 && <p className="text-sm text-slate-600">No hay plantillas aprobadas por Meta.</p>}
            <ul className="space-y-2">
              {data.templates
                .filter((t) => t.name.toLowerCase().includes(search.toLowerCase()))
                .map((t) => {
                  const { unsupported } = templateFields(t);
                  return (
                    <li key={`${t.name}-${t.language}`}>
                      <button
                        type="button"
                        disabled={!!unsupported}
                        onClick={() => choose(t)}
                        className="w-full rounded-md border border-slate-300 p-3 text-left text-sm enabled:hover:bg-slate-50 disabled:bg-slate-100 disabled:text-slate-600"
                      >
                        <span className="font-medium">{t.name}</span>{' '}
                        <span className="text-xs text-slate-600">
                          {t.language} · {t.category.toLowerCase()}
                        </span>
                        <span className="mt-1 line-clamp-3 block whitespace-pre-wrap">{renderTemplate(t, [], [])}</span>
                        {unsupported && <span className="mt-1 block text-xs">No se puede enviar desde aquí: {unsupported.toLowerCase()}.</span>}
                      </button>
                    </li>
                  );
                })}
            </ul>
            <Freshness library={data} sync={() => void sync()} />
          </div>
        )
      )}
    </Dialog>
  );
}

export function ProductPicker({ busy, error, onSend, onClose }: PickerProps) {
  const { data, error: loadError, sync } = useLibrary();
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [text, setText] = useState('');
  // WhatsApp solo admite productos de un mismo catálogo en cada mensaje.
  const catalogId = chosen[0]?.split('\n')[0];

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!catalogId) return;
    void onSend({ type: 'products', catalogId, retailerIds: chosen.map((c) => c.split('\n')[1]!), ...(text.trim() ? { text: text.trim() } : {}) });
  }
  return (
    <Dialog title="Enviar productos" onClose={onClose}>
      <Failure>{loadError}</Failure>
      {data && (
        <form onSubmit={submit} className="space-y-4">
          <Input label="Buscar producto" value={search} onChange={(e) => setSearch(e.target.value)} />
          {data.products.length === 0 && <p className="text-sm text-slate-600">No hay productos en el catálogo de WhatsApp.</p>}
          <ul className="max-h-64 space-y-1 overflow-y-auto">
            {data.products
              .filter((p) => `${p.name} ${p.retailerId}`.toLowerCase().includes(search.toLowerCase()))
              .map((p) => {
                const key = `${p.catalogId}\n${p.retailerId}`;
                const on = chosen.includes(key);
                return (
                  <li key={key}>
                    <label className="flex items-center gap-3 rounded-md p-2 text-sm hover:bg-slate-50">
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={!on && (chosen.length >= 30 || (!!catalogId && p.catalogId !== catalogId))}
                        onChange={() => setChosen(on ? chosen.filter((c) => c !== key) : [...chosen, key])}
                      />
                      <span>
                        {p.name} <span className="text-slate-600">{p.price}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
          </ul>
          <Textarea label="Texto (opcional)" value={text} maxLength={1024} rows={2} onChange={(e) => setText(e.target.value)} />
          <Failure>{error}</Failure>
          <Button type="submit" disabled={busy || !chosen.length}>
            {chosen.length > 1 ? `Enviar ${chosen.length} productos` : 'Enviar producto'}
          </Button>
          <Freshness library={data} sync={() => void sync()} />
        </form>
      )}
    </Dialog>
  );
}

export function LocationPicker({ busy, error, onSend, onClose }: PickerProps) {
  const [point, setPoint] = useState('');
  const locate = useAction();
  function useMine() {
    void locate.run(async () => {
      const { coords } = await new Promise<GeolocationPosition>((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, () => reject(new Error('El navegador no ha dado la ubicación')), { timeout: 10_000 }),
      );
      setPoint(`${coords.latitude.toFixed(6)}, ${coords.longitude.toFixed(6)}`);
    });
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const [latitude, longitude] = point.split(',').map(Number) as [number, number];
    void onSend({ type: 'location', latitude, longitude, name: field(form, 'name') || undefined, address: field(form, 'address') || undefined });
  }
  return (
    <Dialog title="Enviar ubicación" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Input
          label="Latitud y longitud"
          hint="Por ejemplo: 40.416775, -3.703790. En Google Maps, botón derecho sobre el punto."
          value={point}
          onChange={(e) => setPoint(e.target.value)}
          pattern="\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*"
          required
        />
        <Button tone="plain" onClick={useMine} disabled={locate.busy}>
          Usar mi ubicación
        </Button>
        <Input label="Nombre (opcional)" name="name" maxLength={200} />
        <Input label="Dirección (opcional)" name="address" maxLength={300} />
        <Failure>{locate.error ?? error}</Failure>
        <Button type="submit" disabled={busy}>
          Enviar ubicación
        </Button>
      </form>
    </Dialog>
  );
}

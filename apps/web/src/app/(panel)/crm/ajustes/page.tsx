'use client';

import { moneyText, parseMoney, type OwnProduct, type Stage } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { amountText, useCurrency } from '@/lib/crm';
import { useUser } from '@/lib/user';

export default function CrmSettingsPage() {
  const agent = useUser().role === 'asesor';
  const stages = useResource<Stage[]>('/pipeline');
  const products = useResource<OwnProduct[]>('/products');
  const currency = useCurrency();
  if (agent) return <Failure>Esto lo llevan el propietario y marketing.</Failure>;
  return (
    <div className="space-y-6">
      <Sections area="CRM y ventas" />
      <h1 className="text-2xl font-semibold">Productos y etapas</h1>
      <Failure>{stages.error ?? products.error}</Failure>
      {stages.data && <Stages key={stages.data.map((s) => s.id + s.name).join()} saved={stages.data} onChange={() => void stages.reload()} />}
      <Card title="Productos y servicios">
        {currency === null && <p className="text-sm">Antes hay que indicar la moneda del negocio, en Configuración.</p>}
        {currency && products.data && (
          <ul className="divide-y divide-slate-200">
            {[...products.data, null].map((p) => (
              <li key={p?.id ?? `nuevo-${products.data!.length}`} className="py-3 first:pt-0 last:pb-0">
                <Product product={p} currency={currency} onChange={() => void products.reload()} />
              </li>
            ))}
          </ul>
        )}
        <p className="mt-4 text-xs text-slate-600">Cambiar un producto no cambia las ventas ya registradas. El catálogo de WhatsApp es aparte y se lleva en Meta.</p>
      </Card>
    </div>
  );
}

function Stages({ saved, onChange }: { saved: Stage[]; onChange: () => void }) {
  const [list, setList] = useState<Array<{ key: string; id?: string; name: string }>>(() => saved.map((s) => ({ key: s.id, ...s })));
  const { busy, error, run } = useAction();
  const swap = (i: number, j: number) => {
    const next = [...list];
    [next[i], next[j]] = [next[j]!, next[i]!];
    setList(next);
  };
  function submit(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      await api('PUT', '/pipeline', { stages: list.map(({ id, name }) => ({ id, name })) });
      onChange();
    });
  }
  return (
    <Card title="Etapas del embudo">
      <form onSubmit={submit} className="space-y-2">
        {list.map((s, i) => (
          <div key={s.key} className="flex flex-wrap items-center gap-2">
            <input
              aria-label={`Etapa ${i + 1}`}
              value={s.name}
              maxLength={40}
              required
              onChange={(e) => setList(list.map((x) => (x === s ? { ...s, name: e.target.value } : x)))}
              className="min-w-24 flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm"
            />
            <Button tone="plain" disabled={i === 0} aria-label={`Subir ${s.name}`} onClick={() => swap(i, i - 1)}>
              ↑
            </Button>
            <Button tone="plain" disabled={i === list.length - 1} aria-label={`Bajar ${s.name}`} onClick={() => swap(i, i + 1)}>
              ↓
            </Button>
            <Button tone="plain" disabled={list.length === 1} aria-label={`Quitar ${s.name}`} onClick={() => setList(list.filter((x) => x !== s))}>
              Quitar
            </Button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2 pt-2">
          <Button tone="plain" disabled={list.length >= 12} onClick={() => setList([...list, { key: crypto.randomUUID(), name: '' }])}>
            Añadir etapa
          </Button>
          <Button type="submit" disabled={busy}>
            Guardar etapas
          </Button>
        </div>
        <Failure>{error}</Failure>
        <p className="text-xs text-slate-600">Una etapa que se quita sigue apareciendo en el historial.</p>
      </form>
    </Card>
  );
}

function Product({ product: p, currency, onChange }: { product: OwnProduct | null; currency: string; onChange: () => void }) {
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  const of = p?.name ?? 'producto nuevo';
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaved(false);
    void run(async () => {
      const priceMinor = parseMoney(field(form, 'price'), currency);
      if (priceMinor === null) throw new Error('No entiendo el precio. Escribe solo la cifra, p. ej. 1.500.000');
      const body = { name: field(form, 'name'), sku: field(form, 'sku'), priceMinor, isActive: p ? form.has('active') : true };
      await api(p ? 'PUT' : 'POST', p ? `/products/${p.id}` : '/products', body);
      setSaved(true);
      onChange();
    });
  }
  return (
    <form onSubmit={submit} aria-label={of} className="grid items-start gap-3 sm:grid-cols-[2fr_1fr_1fr_auto]">
      <Input label="Nombre" name="name" defaultValue={p?.name} maxLength={160} required />
      <Input label="Referencia" name="sku" defaultValue={p?.sku ?? ''} maxLength={60} />
      <Input
        label={`Precio (${currency})`}
        name="price"
        inputMode="decimal"
        required
        defaultValue={p && p.currency === currency ? amountText(p.priceMinor, currency) : ''}
        {...(p ? { hint: moneyText(p.priceMinor, p.currency) } : {})}
      />
      <div className="flex items-center gap-3 sm:mt-6">
        {p && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="active" defaultChecked={p.isActive} />A la venta
          </label>
        )}
        <Button type="submit" tone={p ? 'plain' : 'primary'} disabled={busy}>
          {p ? 'Guardar' : 'Añadir'}
        </Button>
        {saved && !busy && p && <span role="status" className="text-sm text-green-800">Guardado</span>}
      </div>
      <Failure>{error}</Failure>
    </form>
  );
}

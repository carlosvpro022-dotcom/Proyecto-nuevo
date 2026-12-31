'use client';

import { moneyText, parseMoney, SOURCES, type OwnProduct, type Sale, type SaleInput, type Source } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { Button, Failure, Input, Select } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { amountText, localTime, useCurrency, useTeam } from '@/lib/crm';
import { useUser } from '@/lib/user';

interface Line {
  key: number;
  productId: string;
  name: string;
  quantity: string;
  price: string;
}
const empty = (key: number): Line => ({ key, productId: '', name: '', quantity: '1', price: '' });

export function SaleForm(props: { link: { opportunityId: string } | { contactId: string }; source?: Source; sellerId?: string | undefined; onDone: (sale: Sale) => void }) {
  const { link, source = 'desconocido', sellerId, onDone } = props;
  const user = useUser();
  const team = useTeam();
  const currency = useCurrency();
  const { data: products } = useResource<OwnProduct[]>('/products');
  const [lines, setLines] = useState([empty(0)]);
  // El identificador nace aquí: repetir el envío no repite la venta.
  const [id] = useState(() => crypto.randomUUID());
  const [now] = useState(() => localTime(new Date().toISOString()));
  const { busy, error, run } = useAction();

  if (currency === null) return <Failure>Falta la moneda del negocio: la indica el propietario en Configuración.</Failure>;
  if (!currency || !products || !team) return <p role="status">Cargando…</p>;

  const available = products.filter((p) => p.isActive && p.currency === currency);
  const change = (key: number, patch: Partial<Line>) => setLines(lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const totals = lines.map((l) => Number(l.quantity) * (parseMoney(l.price, currency) ?? NaN));
  const total = totals.reduce((a, b) => a + b, 0);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const items = lines.map((l) => {
        const unitPriceMinor = parseMoney(l.price, currency!);
        if (unitPriceMinor === null) throw new Error(`No entiendo el precio «${l.price}». Escríbelo así: ${moneyText(150_000, currency!)}`);
        return { name: l.name, quantity: Number(l.quantity), unitPriceMinor, ...(l.productId ? { productId: l.productId } : {}) };
      });
      const soldAt = field(form, 'soldAt');
      const body: SaleInput = {
        id, ...link, currency: currency!, items, source: field(form, 'source') as Source,
        ...(field(form, 'seller') ? { sellerId: field(form, 'seller') } : {}),
        ...(soldAt !== now ? { soldAt: new Date(soldAt).toISOString() } : {}),
      };
      onDone(await api<Sale>('POST', '/sales', body));
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {lines.map((l, i) => (
        <fieldset key={l.key} className="grid gap-3 rounded-md bg-slate-50 p-3 sm:grid-cols-2">
          <legend className="sr-only">Producto {i + 1}</legend>
          {available.length > 0 && (
            <Select
              label="Del catálogo"
              value={l.productId}
              onChange={(e) => {
                const p = available.find((x) => x.id === e.target.value);
                change(l.key, p ? { productId: p.id, name: p.name, price: amountText(p.priceMinor, currency) } : { productId: '' });
              }}
            >
              <option value="">Otro</option>
              {available.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          )}
          <Input label="Producto o servicio" value={l.name} readOnly={Boolean(l.productId)} maxLength={160} required onChange={(e) => change(l.key, { name: e.target.value })} />
          <Input label="Cantidad" type="number" min={1} max={100000} value={l.quantity} required onChange={(e) => change(l.key, { quantity: e.target.value })} />
          <Input label={`Precio por unidad (${currency})`} inputMode="decimal" value={l.price} required onChange={(e) => change(l.key, { price: e.target.value })} />
          {lines.length > 1 && (
            <button type="button" className="justify-self-start text-sm text-marca underline" onClick={() => setLines(lines.filter((x) => x !== l))}>
              Quitar
            </button>
          )}
        </fieldset>
      ))}
      <button type="button" className="text-sm text-marca underline" onClick={() => setLines([...lines, empty(Math.max(...lines.map((l) => l.key)) + 1)])}>
        Añadir otro producto
      </button>
      <div className="grid gap-3 sm:grid-cols-2">
        <Select label="Origen" name="source" defaultValue={source}>
          {Object.entries(SOURCES).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </Select>
        <Input label="Fecha" name="soldAt" type="datetime-local" defaultValue={now} max={now} required />
        {user.role !== 'asesor' && (
          <Select label="Asesor" name="seller" defaultValue={team.some((p) => p.id === sellerId) ? sellerId : user.id}>
            {team.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
      </div>
      <p className="text-sm">
        Total: <strong>{Number.isFinite(total) ? moneyText(total, currency) : '—'}</strong>
      </p>
      <Failure>{error}</Failure>
      <Button type="submit" disabled={busy}>
        Registrar venta
      </Button>
    </form>
  );
}

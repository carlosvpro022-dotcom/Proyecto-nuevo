'use client';

import { digitsOf, PROPOSAL_KINDS, SIMULATED_KINDS, type Proposal, type ProposalKind } from '@nexus/contracts';
import { useState, type FormEvent } from 'react';
import { ProposalItem } from '@/components/propuesta';
import { Button, Card, Failure, Input, Select, Textarea } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';

export default function ApprovalsPage() {
  const { data, error, reload } = useResource<Proposal[]>('/proposals', 4_000);
  const [creating, setCreating] = useState(false);
  const pending = data?.filter((p) => p.state === 'pending') ?? [];
  const rest = data?.filter((p) => p.state !== 'pending') ?? [];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Aprobaciones</h1>
        {!creating && <Button onClick={() => setCreating(true)}>Nueva propuesta de prueba</Button>}
      </div>
      <p className="rounded-md bg-blue-50 px-3 py-2 text-sm text-blue-900">
        Aquí llegan los borradores de las reglas, lo que se quiere publicar en Facebook, las campañas, los envíos a varias personas y todo lo que salió con un resultado en duda. Lo marcado como «simulado» sirve para practicar y no
        sale a ningún sitio.
      </p>
      {creating && <NewProposal onDone={() => (setCreating(false), void reload())} />}
      <Failure>{error}</Failure>
      {!data && !error && <p role="status">Cargando…</p>}
      {data && (
        <>
          <section aria-label="Pendientes" className="space-y-3">
            <h2 className="font-semibold">Pendientes ({pending.length})</h2>
            {pending.length === 0 && <p className="text-sm text-slate-600">No hay nada que revisar.</p>}
            {pending.map((p) => (
              <ProposalItem key={p.id} proposal={p} onChange={reload} />
            ))}
          </section>
          {rest.length > 0 && (
            <section aria-label="Historial" className="space-y-3">
              <h2 className="font-semibold">Historial</h2>
              {rest.map((p) => (
                <ProposalItem key={p.id} proposal={p} onChange={reload} />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}

function NewProposal({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = useState<ProposalKind>('simulado.mensaje');
  const { busy, error, run } = useAction();
  const { spends } = PROPOSAL_KINDS[kind];

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const currency = field(form, 'currency').toUpperCase();
      if (spends && !/^[A-Z]{3}$/.test(currency)) throw new Error('Escribe la moneda en tres letras, p. ej. EUR');
      await api('POST', '/proposals', {
        kind,
        summary: form.get('summary'),
        payload: { text: form.get('text') },
        ...(spends ? { maxSpendMinor: Math.round(Number(form.get('amount')) * 10 ** digitsOf(currency)), currency } : {}),
      });
      onDone();
    });
  }

  return (
    <Card title="Nueva propuesta de prueba">
      <form onSubmit={submit} className="space-y-4">
        <Select label="Tipo" value={kind} onChange={(e) => setKind(e.target.value as ProposalKind)}>
          {SIMULATED_KINDS.map((key) => (
            <option key={key} value={key}>
              {PROPOSAL_KINDS[key].label}
            </option>
          ))}
        </Select>
        <Input label="Resumen" name="summary" maxLength={200} required />
        <Textarea label="Contenido" name="text" maxLength={4096} required />
        {spends && (
          <div className="grid grid-cols-2 gap-3">
            <Input label="Gasto máximo" name="amount" type="number" min="0.01" step="any" required />
            <Input label="Moneda" name="currency" placeholder="EUR" maxLength={3} required />
          </div>
        )}
        <Failure>{error}</Failure>
        <div className="flex gap-2">
          <Button type="submit" disabled={busy}>
            Enviar a aprobación
          </Button>
          <Button tone="plain" onClick={onDone}>
            Cancelar
          </Button>
        </div>
      </form>
    </Card>
  );
}

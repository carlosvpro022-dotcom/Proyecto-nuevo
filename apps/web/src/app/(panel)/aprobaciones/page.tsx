'use client';

import { canApprove, isProposalKind, PROPOSAL_KINDS, SIMULATED_KINDS, type Proposal, type ProposalKind, type ProposalState } from '@nexus/contracts';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { Button, Card, Failure, Input, Select, Textarea, when } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { useUser } from '@/lib/user';

const STATES: Record<ProposalState, [label: string, style: string]> = {
  draft: ['Borrador', 'bg-slate-100 text-slate-700'],
  pending: ['Pendiente', 'bg-amber-100 text-amber-900'],
  approved: ['Aprobada, en cola', 'bg-blue-100 text-blue-900'],
  executing: ['Saliendo', 'bg-blue-100 text-blue-900'],
  executed: ['Hecha', 'bg-green-100 text-green-900'],
  failed: ['Rechazada por el destino', 'bg-red-100 text-red-900'],
  unknown: ['Resultado dudoso', 'bg-red-100 text-red-900'],
  rejected: ['Rechazada', 'bg-slate-100 text-slate-700'],
  expired: ['Caducada', 'bg-slate-100 text-slate-700'],
  cancelled: ['Retirada', 'bg-slate-100 text-slate-700'],
};
const ORIGINS = { human: 'Persona', ai: 'Inteligencia artificial', rule: 'Regla automática' };

function digitsOf(currency: string): number {
  return new Intl.NumberFormat('es', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
}
function money(minor: number, currency: string): string {
  return new Intl.NumberFormat('es', { style: 'currency', currency }).format(minor / 10 ** digitsOf(currency));
}

/** De un mensaje de texto basta el texto; de lo demás se muestra todo. */
function contentOf(p: Proposal): Record<string, unknown> {
  const message = p.payload.message as { type?: string; text?: string } | undefined;
  if (!message) return p.payload;
  return message.type === 'text' ? { texto: message.text } : message;
}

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
        Aquí llegan los borradores de las reglas y los envíos cuyo resultado está en duda. Lo marcado como «simulado» sirve para practicar y no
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
              <Item key={p.id} proposal={p} onChange={reload} />
            ))}
          </section>
          {rest.length > 0 && (
            <section aria-label="Historial" className="space-y-3">
              <h2 className="font-semibold">Historial</h2>
              {rest.map((p) => (
                <Item key={p.id} proposal={p} onChange={reload} />
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}

function Item({ proposal: p, onChange }: { proposal: Proposal; onChange: () => Promise<void> }) {
  const user = useUser();
  const { busy, error, run } = useAction();
  const [asking, setAsking] = useState<'reject' | 'executed' | 'failed'>();
  const decides = canApprove(user.role, p.kind);
  const [state, style] = STATES[p.state];
  const spend = p.maxSpendMinor !== null && p.currency ? money(p.maxSpendMinor, p.currency) : null;

  const act = (action: string, body?: object) =>
    run(async () => {
      try {
        await api('POST', `/proposals/${p.id}/${action}`, body);
        setAsking(undefined);
      } finally {
        await onChange();
      }
    });

  function answer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = new FormData(event.currentTarget).get('text');
    void (asking === 'reject' ? act('reject', { reason: text }) : act('resolve', { result: asking, note: text }));
  }

  return (
    <article aria-label={p.summary} className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-medium">{p.contactName ? `Para ${p.contactName} · ${p.summary}` : p.summary}</h3>
          <p className="text-xs text-slate-600">
            {isProposalKind(p.kind) ? PROPOSAL_KINDS[p.kind].label : p.kind} · {ORIGINS[p.origin]}
            {p.createdByName && `: ${p.createdByName}`} · {when(p.createdAt)}
          </p>
        </div>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${style}`}>{state}</span>
      </div>
      <dl className="mt-3 space-y-1 rounded-md bg-slate-50 p-3 text-sm">
        {Object.entries(contentOf(p)).map(([key, value]) => (
          <div key={key}>
            <dt className="sr-only">{key}</dt>
            <dd className="break-words whitespace-pre-wrap">{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
          </div>
        ))}
      </dl>
      {p.conversationId && (
        <Link href={`/atencion?c=${p.conversationId}`} className="mt-2 inline-block text-sm text-marca underline">
          Abrir la conversación
        </Link>
      )}
      {spend && (
        <p className="mt-2 text-sm">
          Gasto máximo: <strong>{spend}</strong>
        </p>
      )}
      <p className="mt-2 text-xs text-slate-600">
        {p.state === 'pending' && `Caduca: ${when(p.expiresAt)}`}
        {p.approvedByName && p.approvedAt && `Aprobada por ${p.approvedByName}, ${when(p.approvedAt)}`}
        {p.externalId && ` · Referencia: ${p.externalId}`}
        {p.error && ` · ${p.error}`}
      </p>
      <Failure>{error}</Failure>

      {asking ? (
        <form onSubmit={answer} className="mt-3 space-y-3">
          <Input label={asking === 'reject' ? 'Motivo del rechazo' : '¿Qué has comprobado en el destino?'} name="text" maxLength={500} required autoFocus />
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>
              Confirmar
            </Button>
            <Button tone="plain" onClick={() => setAsking(undefined)}>
              Volver
            </Button>
          </div>
        </form>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {p.state === 'pending' && decides && (
            <>
              <Button disabled={busy} onClick={() => void act('approve', { payloadHash: p.payloadHash })}>
                {spend ? `Aprobar gasto de hasta ${spend}` : 'Aprobar'}
              </Button>
              <Button tone="plain" disabled={busy} onClick={() => setAsking('reject')}>
                Rechazar
              </Button>
            </>
          )}
          {((p.state === 'pending' && !decides) || p.state === 'approved') && (
            <Button tone="plain" disabled={busy} onClick={() => void act('cancel')}>
              Retirar
            </Button>
          )}
          {p.state === 'unknown' && decides && (
            <>
              <Button tone="plain" onClick={() => setAsking('executed')}>
                Sí llegó
              </Button>
              <Button tone="plain" onClick={() => setAsking('failed')}>
                No llegó
              </Button>
            </>
          )}
        </div>
      )}
    </article>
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

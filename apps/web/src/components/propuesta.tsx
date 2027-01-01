'use client';

import { canApprove, isProposalKind, moneyText, PROPOSAL_KINDS, type Proposal, type ProposalState } from '@nexus/contracts';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { Basis } from '@/components/ia/fuentes';
import { AdContent, SendContent } from '@/components/marketing/anuncio';
import { Button, Failure, Input, when } from '@/components/ui';
import { api, useAction } from '@/lib/api';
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

/** De un mensaje de texto basta el texto; de lo demás se muestra todo. */
function contentOf(p: Proposal): Record<string, unknown> {
  const message = p.payload.message as { type?: string; text?: string } | undefined;
  if (!message) return p.payload;
  return message.type === 'text' ? { texto: message.text } : message;
}

export function ProposalItem({ proposal: p, onChange }: { proposal: Proposal; onChange: () => Promise<void> }) {
  const user = useUser();
  const { busy, error, run } = useAction();
  const [asking, setAsking] = useState<'reject' | 'executed' | 'failed'>();
  const decides = canApprove(user.role, p.kind);
  const [stateName, style] = STATES[p.state];
  const state = p.state === 'approved' && p.payload.publishAt ? 'Aprobada, sale a su hora' : stateName;
  const spend = p.maxSpendMinor !== null && p.currency ? moneyText(p.maxSpendMinor, p.currency) : null;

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
      <div className="mt-3 rounded-md bg-slate-50 p-3 text-sm"><Body proposal={p} /></div>
      {p.basis && (
        <div className="mt-2">
          <Basis basis={p.basis} />
        </div>
      )}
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

function Body({ proposal: p }: { proposal: Proposal }) {
  if (p.kind.startsWith('pagina.')) return <PageContent proposal={p} />;
  if (p.kind.startsWith('anuncio.')) return <AdContent proposal={p} />;
  return p.kind === 'masivo.enviar' ? <SendContent proposal={p} /> : <Content proposal={p} />;
}

function Content({ proposal }: { proposal: Proposal }) {
  return (
    <dl className="space-y-1">
      {Object.entries(contentOf(proposal)).map(([key, value]) => (
        <div key={key}>
          <dt className="sr-only">{key}</dt>
          <dd className="break-words whitespace-pre-wrap">{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Lo que se verá en Facebook, y sobre qué se actúa. */
function PageContent({ proposal: p }: { proposal: Proposal }) {
  const v = p.payload as { message?: string; link?: string; fileId?: string; publishAt?: string; before?: string | null };
  return (
    <div className="space-y-2">
      {v.publishAt && (
        <p>
          Se publicará: <strong>{when(v.publishAt)}</strong>
        </p>
      )}
      {v.before !== undefined && (
        <blockquote className="border-l-4 border-slate-300 pl-2 break-words whitespace-pre-wrap text-slate-600">
          <span className="sr-only">Ahora: </span>
          {v.before ?? 'Sin texto'}
        </blockquote>
      )}
      {v.message && <p className="break-words whitespace-pre-wrap">{v.message}</p>}
      {/* eslint-disable-next-line @next/next/no-img-element -- la sirve nuestra API, con sesión */}
      {v.fileId && <img src={`/api/files/${v.fileId}`} alt="Foto que se publicará" className="max-h-64 rounded" />}
      {v.link && (
        <a href={v.link} target="_blank" rel="noreferrer" className="break-all text-marca underline">
          {v.link}
        </a>
      )}
    </div>
  );
}

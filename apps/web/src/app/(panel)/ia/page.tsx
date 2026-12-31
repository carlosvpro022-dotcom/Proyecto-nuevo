'use client';

import { AI_MODELS, AI_REASONS, AI_TASKS, usdText, type AiModel, type AiRun, type AiSettings } from '@nexus/contracts';
import Link from 'next/link';
import { Sections } from '@/components/secciones';
import { Card, Failure, when } from '@/components/ui';
import { useAi } from '@/lib/ia';
import { useUser } from '@/lib/user';

const STATES = { queued: 'En espera', running: 'En marcha', done: 'Hecha', failed: 'Falló', skipped: 'No se hizo' };

export default function AiPage() {
  const agent = useUser().role === 'asesor';
  return (
    <div className="space-y-6">
      <Sections area="Inteligencia artificial" />
      <h1 className="text-2xl font-semibold">Inteligencia artificial</h1>
      <p className="max-w-prose text-sm text-slate-700">
        Resume conversaciones, las clasifica y prepara borradores. No envía nada: cada borrador espera a que una persona lo apruebe.
      </p>
      {agent ? <p className="text-sm">En cada conversación tienes «Resumir» y «Pedir borrador». Lo que sabe del negocio está en Conocimiento.</p> : <Activity />}
    </div>
  );
}

function Activity() {
  const settings = useAi<AiSettings>('/ai/settings');
  const runs = useAi<AiRun[]>('/ai/runs');
  const s = settings.data;
  const cap = s?.monthlyCapUsd ? s.monthlyCapUsd * 1_000_000 : null;
  return (
    <>
      <Failure>{settings.error ?? runs.error}</Failure>
      {s && (
        <Card title="Este mes">
          <p className={`mb-4 rounded-md px-3 py-2 text-sm ${s.unavailable ? 'bg-amber-50 text-amber-950' : 'bg-green-50 text-green-900'}`}>
            {s.unavailable ? `${AI_REASONS[s.unavailable]}. La atención manual no cambia.` : `En marcha con ${AI_MODELS[s.model]}`}{' '}
            <Link href="/ia/ajustes" className="underline">
              Ajustes
            </Link>
          </p>
          <p className="text-sm">
            Gastado: <strong>{usdText(s.spentMicros)}</strong> {cap ? `de ${usdText(cap)}` : '(sin tope fijado)'}
          </p>
          {cap && <progress aria-label="Gasto del mes" className="mt-2 h-3 w-full" max={cap} value={Math.min(cap, s.spentMicros)} />}
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            {([['Ejecuciones', s.month.runs], ['Fallidas', s.month.failed], ['Borradores', s.month.drafts], ['Aprobados', s.month.approved]] as const).map(([k, v]) => (
              <div key={k}>
                <dt className="text-slate-600">{k}</dt>
                <dd className="text-xl font-semibold">{v}</dd>
              </div>
            ))}
          </dl>
        </Card>
      )}
      <Card title="Actividad">
        {runs.data && !runs.data.length && <p className="text-sm">Todavía no ha hecho nada.</p>}
        <ul className="divide-y divide-slate-200 text-sm">
          {runs.data?.map((r) => (
            <li key={r.id} className="py-3 first:pt-0 last:pb-0">
              <p className="flex flex-wrap justify-between gap-2">
                <span>
                  <strong>{AI_TASKS[r.task]}</strong> · {r.requestedByName ? `la pidió ${r.requestedByName}` : 'automática'}
                  {r.isCase && ' · evaluación'}
                </span>
                <span>
                  {STATES[r.state]}
                  {r.costMicros > 0 && ` · ${r.costIsEstimate ? 'hasta ' : ''}${usdText(r.costMicros)}`}
                </span>
              </p>
              <p className="text-xs text-slate-600">
                {when(r.at)}
                {r.reason && ` · ${AI_REASONS[r.reason]}`}
                {r.model && ` · ${AI_MODELS[r.model as AiModel]?.split(' (')[0] ?? r.model}`}
                {r.inputTokens !== null && ` · ${r.inputTokens} tokens leídos y ${r.outputTokens} escritos`}
                {r.promptVersion && ` · instrucciones ${r.promptVersion}`}
                {r.conversationId && (
                  <>
                    {' · '}
                    <Link href={`/atencion?c=${r.conversationId}`} className="text-marca underline">
                      Conversación
                    </Link>
                  </>
                )}
              </p>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

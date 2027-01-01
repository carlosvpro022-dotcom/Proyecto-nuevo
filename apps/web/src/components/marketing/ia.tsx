'use client';

import { AI_REASONS, type MarketingAi, type MarketingAiInput, type MarketingAiRun, type MarketingSource } from '@nexus/contracts';
import { Button, Failure } from '@/components/ui';
import { api, useAction } from '@/lib/api';
import { useMarketing } from '@/lib/marketing';

/** La última ejecución de una tarea y cómo pedir otra. */
export function useMarketingAi(task: MarketingAiInput['task']) {
  const { data, error, reload } = useMarketing<MarketingAi>('/marketing/ai');
  const action = useAction();
  const run = data?.runs.find((r) => r.task === task);
  return {
    run, busy: action.busy, error: error ?? action.error, unavailable: data?.unavailable ?? null, ready: Boolean(data),
    working: run?.state === 'queued' || run?.state === 'running',
    ask: (input: MarketingAiInput) =>
      action.run(async () => {
        await api('POST', '/marketing/ai', input);
        await reload();
      }),
  };
}
type Hook = ReturnType<typeof useMarketingAi>;

/** Botón para pedirlo y, si no se puede o no salió, por qué. */
export function AskAi({ ai, label, input, submit, disabled }: { ai: Hook; label: string; input?: MarketingAiInput; submit?: boolean; disabled?: boolean }) {
  const r = ai.run;
  return (
    <div className="space-y-2">
      <Button
        type={submit ? 'submit' : 'button'}
        tone="plain"
        disabled={disabled || ai.busy || ai.working || !ai.ready || ai.unavailable !== null}
        onClick={input && (() => void ai.ask(input))}
      >
        {ai.working ? 'Trabajando…' : label}
      </Button>
      {ai.unavailable && <p className="text-xs text-slate-700">{AI_REASONS[ai.unavailable]}. Puedes hacerlo a mano.</p>}
      {!ai.unavailable && r?.reason && <p className="text-sm text-amber-900">No salió: {AI_REASONS[r.reason].toLowerCase()}.</p>}
      <Failure>{ai.error}</Failure>
    </div>
  );
}

const KINDS = { datos: 'Datos del negocio', conocimiento: 'Conocimiento del negocio', web: 'Web' };
export function Sources({ sources }: { sources: MarketingSource[] }) {
  if (!sources.length) return null;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer">Fuentes ({sources.length})</summary>
      <ol className="mt-1 list-decimal space-y-1 pl-5">
        {sources.map((s, i) => (
          <li key={i} className="break-words">
            {KINDS[s.kind]}:{' '}
            {s.kind === 'web' ? (
              <a href={s.url} target="_blank" rel="noreferrer" className="text-marca underline">
                {s.title}
              </a>
            ) : (
              <>
                <strong>{s.title}.</strong> <span className="whitespace-pre-wrap">{s.text}</span>
              </>
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

export const doneRun = (r: MarketingAiRun | undefined) => (r?.state === 'done' ? r : undefined);

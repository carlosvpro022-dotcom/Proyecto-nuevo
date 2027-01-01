'use client';

import { AI_INTENTS, AI_INTEREST, AI_REASONS, AI_TASKS, type AiConversation, type ConversationTask } from '@nexus/contracts';
import { useState } from 'react';
import { Button, Failure, when } from '@/components/ui';
import { api, useAction } from '@/lib/api';
import { useAi } from '@/lib/ia';
import { AiMark } from './fuentes';

/** Lo que la IA aporta a una conversación. Si no está disponible, ocupa una línea y no estorba. */
export function AiStrip({ id }: { id: string }) {
  const { data, reload } = useAi<AiConversation>(`/ai/conversations/${id}`, id);
  const { busy, error, run } = useAction();
  const [open, setOpen] = useState(false);
  if (!data || (data.unavailable === 'apagada' && !data.analysis)) return null;
  const { analysis: a, noDraft: n } = data;
  const ask = (task: ConversationTask) =>
    void run(async () => {
      await api('POST', `/ai/conversations/${id}/runs`, { task });
      await reload();
    });
  const working = (task: ConversationTask) => data.working.includes(task);
  const problem = n && (n.reason ? AI_REASONS[n.reason] : n.blocked.length ? `Descarté el borrador porque decía ${n.blocked.map((b) => `«${b}»`).join(', ')}, que no consta en el conocimiento` : 'Este mensaje no necesita respuesta');

  return (
    <section aria-label="Inteligencia artificial" className="space-y-2 border-b border-violet-200 bg-violet-50 px-4 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <AiMark />
        {a && (
          <>
            <span className="rounded-full bg-white px-2 py-0.5 text-xs">{AI_INTENTS[a.intent]}</span>
            <span className="rounded-full bg-white px-2 py-0.5 text-xs">{AI_INTEREST[a.interest]}</span>
            <button type="button" aria-expanded={open} className="text-marca underline" onClick={() => setOpen(!open)}>
              {open ? 'Ocultar resumen' : 'Ver resumen'}
            </button>
          </>
        )}
        <span className="flex-1" />
        {data.unavailable ? (
          <span className="text-xs text-slate-700">{AI_REASONS[data.unavailable]}. Puedes responder a mano.</span>
        ) : (
          <span className="flex gap-2">
            {(['analizar', 'responder'] as const).map((task) => (
              <Button key={task} tone="plain" className="py-1!" disabled={busy || working(task)} onClick={() => ask(task)}>
                {working(task) ? 'Pensando…' : task === 'responder' ? 'Pedir borrador' : a ? 'Resumir otra vez' : 'Resumir'}
              </Button>
            ))}
          </span>
        )}
      </div>
      {a && open && (
        <div className="max-h-40 space-y-1 overflow-y-auto">
          <p>{a.summary}</p>
          <p>
            <strong>Siguiente paso:</strong> {a.nextStep}
          </p>
          <p>
            <strong>{AI_INTEREST[a.interest]}:</strong> {a.interestReason}
          </p>
          {a.suspicious && <p className="font-medium text-red-900">El cliente intentó dar órdenes a la IA.</p>}
          {a.warnings.map((w) => (
            <p key={w} className="text-orange-950">
              Revisa: {w}
            </p>
          ))}
          <p className="text-xs text-slate-700">
            {AI_TASKS.analizar} con {a.messages === 1 ? '1 mensaje' : `los últimos ${a.messages} mensajes`}, {when(a.at)}.{a.outdated && ' Hay mensajes posteriores.'}
          </p>
        </div>
      )}
      {problem && !working('responder') && (
        <p role="status" className="text-xs">
          Sin borrador: {problem}.{n.missing.length > 0 && ` Falta saber: ${n.missing.join(' · ')}.`}
        </p>
      )}
      <Failure>{error}</Failure>
    </section>
  );
}

'use client';

import { AI_REASONS, EVALUATION_GOAL, parseTranscript, VERDICTS, type AiCase, type Verdict } from '@nexus/contracts';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { Basis } from '@/components/ia/fuentes';
import { Sections } from '@/components/secciones';
import { Button, Card, Failure, Input, Textarea } from '@/components/ui';
import { api, field, useAction, useResource } from '@/lib/api';
import { useAi } from '@/lib/ia';
import { useUser } from '@/lib/user';

export default function EvaluationPage() {
  const owner = useUser().role === 'propietario';
  if (!owner) return <Failure>La evaluación la hace el propietario.</Failure>;
  return (
    <div className="space-y-6">
      <Sections area="Inteligencia artificial" />
      <h1 className="text-2xl font-semibold">Evaluación</h1>
      <p className="max-w-prose text-sm text-slate-700">
        Reúne conversaciones sin datos personales, pide los borradores y di si te sirven. De aquí no sale ningún mensaje. La meta es juzgar {EVALUATION_GOAL.cases}, con un{' '}
        {EVALUATION_GOAL.usefulPercent} % útiles y ninguno con datos inventados.
      </p>
      <Suspense>
        <Evaluation />
      </Suspense>
    </div>
  );
}

function Evaluation() {
  const from = useSearchParams().get('c');
  const { data, error, reload } = useAi<AiCase[]>('/ai/cases');
  const all = useAction();
  const [note, setNote] = useState<string>();
  const cases = data ?? [];
  const judged = cases.filter((c) => c.run?.verdict);
  const useful = judged.filter((c) => c.run!.verdict === 'util').length;
  const invented = judged.filter((c) => c.run!.invents).length;
  const waiting = cases.some((c) => c.run?.state === 'queued' || c.run?.state === 'running');
  return (
    <>
      <Failure>{error}</Failure>
      {data && (
        <Card title="Resultado">
          <dl className="grid grid-cols-3 gap-3 text-sm">
            <div>
              <dt className="text-slate-600">Juzgadas</dt>
              <dd className="text-xl font-semibold">
                {judged.length} de {EVALUATION_GOAL.cases}
              </dd>
            </div>
            <div>
              <dt className="text-slate-600">Útiles</dt>
              <dd className="text-xl font-semibold">{judged.length ? `${Math.floor((useful / judged.length) * 100)} %` : '—'}</dd>
            </div>
            <div>
              <dt className="text-slate-600">Con datos inventados</dt>
              <dd className="text-xl font-semibold">{judged.length ? invented : '—'}</dd>
            </div>
          </dl>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button
              disabled={all.busy || waiting || !cases.length}
              onClick={() =>
                void all.run(async () => {
                  const { count } = await api<{ count: number }>('POST', '/ai/cases/runs');
                  setNote(count ? `Pedidos: ${count}` : 'Todos tienen ya su borrador');
                  await reload();
                })
              }
            >
              Pedir los borradores que faltan
            </Button>
            <span role="status" className="text-sm">
              {waiting ? 'Pensando…' : note}
            </span>
          </div>
          <Failure>{all.error}</Failure>
        </Card>
      )}
      <NewCase key={`${from}-${cases.length}`} from={from} onAdded={() => void reload()} />
      <ul className="space-y-3">
        {cases.map((c, i) => (
          <li key={c.id}>
            <Case item={c} number={i + 1} onChange={() => void reload()} />
          </li>
        ))}
      </ul>
    </>
  );
}

function NewCase({ from, onAdded }: { from: string | null; onAdded: () => void }) {
  const path = from ? `/ai/conversations/${from}/transcript` : null;
  return (
    <Card title="Añadir una conversación">
      {path ? <FromConversation path={path} id={from!} onAdded={onAdded} /> : <CaseForm title="" text="" onAdded={onAdded} />}
    </Card>
  );
}

function FromConversation({ path, id, onAdded }: { path: string; id: string; onAdded: () => void }) {
  const { data, error } = useResource<{ title: string; text: string }>(path);
  if (error) return <Failure>{error}</Failure>;
  if (!data) return <p role="status">Cargando…</p>;
  return <CaseForm title={data.title} text={data.text} conversationId={id} onAdded={onAdded} />;
}

function CaseForm({ title, text, conversationId, onAdded }: { title: string; text: string; conversationId?: string; onAdded: () => void }) {
  const { busy, error, run } = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    void run(async () => {
      const messages = parseTranscript(field(form, 'text'));
      await api('POST', '/ai/cases', { title: field(form, 'title'), messages, ...(conversationId ? { conversationId } : {}) });
      element.reset();
      onAdded();
    });
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      <Input label="Título" name="title" defaultValue={title} maxLength={120} required />
      <Textarea
        label="Conversación"
        name="text"
        rows={6}
        defaultValue={text}
        required
        placeholder={'Cliente: Hola, ¿qué tasa manejan?\nNegocio: Buenas, ¿para qué monto?\nCliente: 5 millones'}
        hint="Una intervención por línea, con «Cliente:» o «Negocio:» delante. Quita nombres y cualquier dato que identifique a la persona: los automatismos no los ven todos."
      />
      <Failure>{error}</Failure>
      <Button type="submit" disabled={busy}>
        Añadir
      </Button>
    </form>
  );
}

function Case({ item: c, number, onChange }: { item: AiCase; number: number; onChange: () => void }) {
  const { busy, error, run } = useAction();
  const r = c.run;
  const act = (method: string, path: string, body?: object) =>
    void run(async () => {
      await api(method, `/ai/cases/${c.id}${path}`, body);
      onChange();
    });
  const judge = (verdict: Verdict, invents: boolean) => act('PUT', '/verdict', { runId: r!.id, verdict, invents });
  return (
    <article aria-label={c.title} className="space-y-3 rounded-lg border border-slate-200 bg-white p-5 text-sm">
      <h2 className="font-semibold">
        {number}. {c.title}
      </h2>
      <div className="max-h-48 space-y-1 overflow-y-auto rounded-md bg-slate-50 p-3">
        {c.messages.map((m, i) => (
          <p key={i} className="whitespace-pre-wrap">
            <strong>{m.from === 'cliente' ? 'Cliente' : 'Negocio'}:</strong> {m.text}
          </p>
        ))}
      </div>
      {r && ['queued', 'running'].includes(r.state) && <p role="status">Pensando…</p>}
      {r?.reason && <p>Sin borrador: {AI_REASONS[r.reason]}.</p>}
      {r?.draft && (
        <div className="space-y-2 rounded-md border border-violet-200 bg-violet-50 p-3">
          <p className="whitespace-pre-wrap">{r.draft.text || 'La IA cree que no hace falta responder.'}</p>
          {r.draft.blocked.length > 0 && (
            <p className="font-medium text-red-900">En una conversación real se habría descartado: {r.draft.blocked.map((b) => `«${b}»`).join(', ')} no consta en el conocimiento.</p>
          )}
          <Basis basis={{ ...r.draft, sources: r.sources }} />
        </div>
      )}
      {r?.draft && (
        <fieldset disabled={busy} className="space-y-2">
          <legend className="font-medium">¿Te sirve?</legend>
          <div className="flex flex-wrap gap-2">
            {(Object.keys(VERDICTS) as Verdict[]).map((v) => (
              <Button key={v} tone={r.verdict === v ? 'primary' : 'plain'} aria-pressed={r.verdict === v} onClick={() => judge(v, r.invents ?? false)}>
                {VERDICTS[v]}
              </Button>
            ))}
          </div>
          {r.verdict && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={r.invents ?? false} onChange={(e) => judge(r.verdict!, e.target.checked)} />
              Se inventa un precio, un plazo o una disponibilidad
            </label>
          )}
        </fieldset>
      )}
      <Failure>{error}</Failure>
      <div className="flex flex-wrap gap-4">
        {r && !['queued', 'running'].includes(r.state) && (
          <button type="button" disabled={busy} className="text-marca underline" onClick={() => act('POST', '/runs')}>
            Pedir otro borrador
          </button>
        )}
        <button type="button" disabled={busy} className="text-marca underline" onClick={() => act('DELETE', '')}>
          Quitar
        </button>
      </div>
    </article>
  );
}

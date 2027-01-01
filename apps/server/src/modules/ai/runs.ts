import { KNOWLEDGE_KINDS, type AiReason, type AiTask, type KnowledgeKind } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';
import type { Spent } from './claude.client.js';
import type { Item } from './prompts.js';

export interface Knowledge extends Item {
  id: string;
}
export async function readKnowledge(q: Queryable): Promise<Knowledge[]> {
  const { rows } = await q.query<{ id: string; kind: KnowledgeKind; title: string; body: string }>(
    'select id, kind, title, body from knowledge_items where is_active order by created_at, id',
  );
  return rows.map((r, i) => ({ ...r, kind: KNOWLEDGE_KINDS[r.kind], ref: `C${i + 1}` }));
}

/** Reserva el coste máximo y anota con qué modelo e instrucciones se hizo. Devuelve el motivo si no puede empezar. */
export async function startRun(q: Queryable, id: string, task: AiTask, model: string, seq: number | null, ceiling: number, prompt: { hash: string; body: string }): Promise<AiReason | null> {
  const why = (await q.query<{ why: AiReason | null }>('select start_ai_run($1, $2) why', [id, ceiling])).rows[0]!.why;
  if (why) return why;
  await q.query('insert into prompt_versions (task, hash, body) values ($1, $2, $3) on conflict do nothing', [task, prompt.hash, prompt.body]);
  await q.query(
    `update ai_runs set model = $2, seen_seq = $3, prompt_version_id = (select id from prompt_versions where task = $4 and hash = $5) where id = $1`,
    [id, model, seq, task, prompt.hash],
  );
  return null;
}

export async function chargeRun(q: Queryable, id: string, s: Spent): Promise<void> {
  await q.query(
    `update ai_runs set input_tokens = $2, output_tokens = $3, cached_tokens = $4, cost_micros = $5, cost_is_estimate = false where id = $1`,
    [id, s.inputTokens, s.outputTokens, s.cachedTokens, s.micros],
  );
}

export async function closeRun(q: Queryable, id: string, state: 'failed' | 'skipped', reason: AiReason): Promise<void> {
  await q.query(`update ai_runs set state = $2, reason = $3, finished_at = now() where id = $1 and state in ('queued', 'running')`, [id, state, reason]);
}

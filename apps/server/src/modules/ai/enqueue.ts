import type { ConversationTask } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';
import { QUEUES } from '../jobs/queues.js';

/** Quien escribe suele mandar varios mensajes seguidos: se espera a que termine. */
const PAUSE_SECONDS = Number(process.env['NODE_ENV'] === 'test' ? 0 : 8);

/** Deja apuntado el trabajo en la misma transacción que el dato que lo provoca. */
export async function enqueueAi(q: Queryable, target: { conversationId: string } | { caseId: string }, task: ConversationTask, requestedBy: string | null): Promise<string> {
  const conversationId = 'conversationId' in target ? target.conversationId : null;
  const caseId = 'caseId' in target ? target.caseId : null;
  const { rows } = await q.query<{ id: string }>(
    `insert into ai_runs (task, conversation_id, case_id, requested_by) values ($1, $2, $3, $4)
     on conflict (conversation_id, task) where state = 'queued' do update set requested_by = coalesce(excluded.requested_by, ai_runs.requested_by)
     returning id`,
    [task, conversationId, caseId, requestedBy],
  );
  const id = rows[0]!.id;
  const wait = requestedBy ? 0 : PAUSE_SECONDS;
  const moved = await q.query(
    `update jobs_outbox set run_at = now() + make_interval(secs => $3) where queue = $1 and ref_id = $2 and dispatched_at is null`,
    [QUEUES.ai, id, wait],
  );
  if (!moved.rowCount) {
    await q.query(
      `insert into jobs_outbox (queue, ref_id, run_at) select $1, $2, now() + make_interval(secs => $3)
        where not exists (select 1 from jobs_outbox where queue = $1 and ref_id = $2 and done_at is null and failed_at is null)`,
      [QUEUES.ai, id, wait],
    );
  }
  return id;
}

/** Lo que ha preparado la IA deja de servir cuando una persona contesta. */
export async function withdrawAiDrafts(q: Queryable, conversationId: string, why: string): Promise<void> {
  await q.query(
    `update action_proposals set state = 'cancelled', cancel_reason = $2 where conversation_id = $1 and origin = 'ai' and state = 'pending'`,
    [conversationId, why],
  );
}

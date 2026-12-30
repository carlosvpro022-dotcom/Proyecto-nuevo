import { Inject, Injectable } from '@nestjs/common';
import type { Proposal, ProposalState } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService } from '../audit/audit.service.js';
import { DestinationRejected, OutboundGateway, type OutboundAction } from '../outbound/outbound.gateway.js';
import { obstacleOf } from './obstacles.js';

/** Pasado este tiempo sin cerrar una ejecución, se da por interrumpida. */
const STUCK_AFTER = '5 minutes';
/** Da tiempo a subir un vídeo. La pasarela tiene límites propios más cortos. */
const DELIVERY_TIMEOUT_MS = 240_000;

@Injectable()
export class ExecutionService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboundGateway) private readonly gateway: OutboundGateway,
  ) {}

  /**
   * Ejecuta una propuesta aprobada, como mucho una vez. Se puede llamar las
   * veces que haga falta: la segunda no encuentra nada que reclamar.
   */
  async run(proposalId: string): Promise<void> {
    const claim = await this.claim(proposalId);
    if (!claim) return;

    // Desde aquí el intento está gastado: pase lo que pase, no se repite solo.
    let state: ProposalState = 'executed';
    let externalId: string | null = null;
    let error: string | null = null;
    try {
      externalId = (await withTimeout(this.gateway.deliver(claim), DELIVERY_TIMEOUT_MS)).externalId;
    } catch (e) {
      state = e instanceof DestinationRejected ? 'failed' : 'unknown';
      error = (e as Error).message.slice(0, 500);
    }
    await this.close(proposalId, claim.executionId, state, externalId, error);
  }

  private claim(proposalId: string): Promise<OutboundAction | null> {
    return this.db.tx(async (q) => {
      // Mismo orden de bloqueo que la parada: primero el indicador, luego la propuesta.
      const flag = await q.query<{ stopped: boolean }>('select emergency_stop stopped from system_flags for share');
      if (flag.rows[0]?.stopped !== false) return null;
      const { rows } = await q.query<Pick<Proposal, 'kind' | 'origin' | 'payload'> & { approvalId: string; lateReply: boolean }>(
        `select p.kind, p.origin, p.payload, a.id "approvalId",
                coalesce((select c.last_inbound_at <= now() - interval '24 hours' from conversations c where c.id = p.conversation_id), false) "lateReply"
           from action_proposals p join approvals a on a.proposal_id = p.id
          where p.id = $1 and p.state = 'approved' and p.expires_at > now()
            for update of p`,
        [proposalId],
      );
      const p = rows[0];
      if (!p) return null;
      // Desde la aprobación pudo bloquearse el contacto, cerrarse la ventana o cambiar la publicación.
      const obstacle = await obstacleOf(q, { id: proposalId, ...p });
      if (obstacle?.code === 'early') throw new Error(obstacle.message);
      if (obstacle) {
        await q.query(`update action_proposals set state = 'cancelled', cancel_reason = $2 where id = $1`, [proposalId, obstacle.message]);
        await this.audit.record(q, 'system', 'propuesta.retirada', { entity: 'proposal', id: proposalId }, { reason: obstacle.code });
        return null;
      }
      const execution = await q.query<{ id: string }>(
        'insert into outbound_executions (approval_id) values ($1) returning id',
        [p.approvalId],
      );
      await q.query(`update action_proposals set state = 'executing' where id = $1`, [proposalId]);
      return { executionId: execution.rows[0]!.id, kind: p.kind, payload: p.payload, lateReply: p.lateReply };
    });
  }

  private close(proposalId: string, executionId: string, state: ProposalState, externalId: string | null, error: string | null) {
    return this.db.tx(async (q) => {
      // Si tardó tanto que ya se dio por interrumpida, se corrige con lo que ahora se sabe.
      const open = await q.query(
        `select 1 from action_proposals where id = $1 and state <> $2 and state in ('executing', 'unknown') for update`,
        [proposalId, state],
      );
      if (!open.rowCount) return;
      await q.query('update outbound_executions set external_id = $2, error = $3, finished_at = now() where id = $1', [
        executionId,
        externalId,
        error,
      ]);
      // Después de la referencia externa: el mensaje la toma al cambiar de estado.
      await q.query('update action_proposals set state = $2 where id = $1', [proposalId, state]);
      await this.audit.record(q, 'system', `ejecucion.${state}`, { entity: 'proposal', id: proposalId }, { externalId, error });
    });
  }

  /** El destino acredita que la ejecución salió, aunque su respuesta se perdiera. */
  async confirm(q: Queryable, executionId: string, externalId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(executionId)) return;
    const { rows } = await q.query<{ id: string }>(
      `select p.id from outbound_executions e join approvals a on a.id = e.approval_id
         join action_proposals p on p.id = a.proposal_id
        where e.id = $1 and p.state in ('executing', 'unknown') for update of p`,
      [executionId],
    );
    const id = rows[0]?.id;
    if (!id) return;
    await q.query('update outbound_executions set external_id = $2, error = null, finished_at = now() where id = $1', [executionId, externalId]);
    await q.query(`update action_proposals set state = 'executed' where id = $1`, [id]);
    await this.audit.record(q, 'system', 'ejecucion.executed', { entity: 'proposal', id }, { externalId, confirmedBy: 'destino' });
  }

  /** Caduca lo vencido y marca como dudoso lo que se quedó a medias. */
  async sweep(): Promise<void> {
    await this.db.tx(async (q) => {
      const { rows } = await q.query<{ id: string; state: string }>(
        `with t as (
           select id from action_proposals
            where (state in ('pending', 'approved') and expires_at <= now())
               or (state = 'executing' and updated_at < now() - $1::interval)
              for update skip locked)
         update action_proposals p
            set state = case when p.state = 'executing' then 'unknown' else 'expired' end::action_state
           from t where p.id = t.id
         returning p.id, p.state`,
        [STUCK_AFTER],
      );
      for (const r of rows) {
        await this.audit.record(
          q,
          'system',
          r.state === 'unknown' ? 'ejecucion.unknown' : 'propuesta.caducada',
          { entity: 'proposal', id: r.id },
          r.state === 'unknown' ? { error: 'interrumpida' } : {},
        );
      }
    });
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Sin respuesta del destino')), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

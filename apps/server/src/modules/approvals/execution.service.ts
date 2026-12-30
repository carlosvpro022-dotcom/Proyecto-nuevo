import { Inject, Injectable } from '@nestjs/common';
import type { ProposalState } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { AuditService } from '../audit/audit.service.js';
import { DestinationRejected, OutboundGateway } from '../outbound/outbound.gateway.js';

/** Pasado este tiempo sin cerrar una ejecución, se da por interrumpida. */
const STUCK_AFTER = '5 minutes';
const DELIVERY_TIMEOUT_MS = 60_000;

interface Claim {
  executionId: string;
  kind: string;
  payload: Record<string, unknown>;
}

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

  private claim(proposalId: string): Promise<Claim | null> {
    return this.db.tx(async (q) => {
      // Mismo orden de bloqueo que la parada: primero el indicador, luego la propuesta.
      const flag = await q.query<{ stopped: boolean }>('select emergency_stop stopped from system_flags for share');
      if (flag.rows[0]?.stopped !== false) return null;
      const { rows } = await q.query<{ kind: string; payload: Record<string, unknown>; approvalId: string }>(
        `select p.kind, p.payload, a.id "approvalId"
           from action_proposals p join approvals a on a.proposal_id = p.id
          where p.id = $1 and p.state = 'approved' and p.expires_at > now()
            for update of p`,
        [proposalId],
      );
      const p = rows[0];
      if (!p) return null;
      const execution = await q.query<{ id: string }>(
        'insert into outbound_executions (approval_id) values ($1) returning id',
        [p.approvalId],
      );
      await q.query(`update action_proposals set state = 'executing' where id = $1`, [proposalId]);
      return { executionId: execution.rows[0]!.id, kind: p.kind, payload: p.payload };
    });
  }

  private close(proposalId: string, executionId: string, state: ProposalState, externalId: string | null, error: string | null) {
    return this.db.tx(async (q) => {
      // Si tardó tanto que ya se dio por interrumpida, se corrige con lo que ahora se sabe.
      const updated = await q.query(
        `update action_proposals set state = $2 where id = $1 and state <> $2 and state in ('executing', 'unknown') returning id`,
        [proposalId, state],
      );
      if (!updated.rowCount) return;
      await q.query('update outbound_executions set external_id = $2, error = $3, finished_at = now() where id = $1', [
        executionId,
        externalId,
        error,
      ]);
      await this.audit.record(q, 'system', `ejecucion.${state}`, { entity: 'proposal', id: proposalId }, { externalId, error });
    });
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

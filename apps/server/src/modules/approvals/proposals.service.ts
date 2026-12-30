import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { canApprove, PROPOSAL_KINDS, type CreateProposal, type Proposal, type ProposalKind, type User } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { SettingsService } from '../settings/settings.service.js';

export const EXECUTION_QUEUE = 'ejecuciones';

const SELECT = `
  select p.id, p.kind, p.origin, p.summary, p.payload, p.payload_hash "payloadHash",
         p.max_spend_minor "maxSpendMinor", p.currency, p.state,
         p.created_by "createdBy", c.name "createdByName",
         ap.name "approvedByName", a.approved_at "approvedAt",
         e.external_id "externalId", e.error,
         p.expires_at "expiresAt", p.created_at "createdAt"
    from action_proposals p
    left join users c on c.id = p.created_by
    left join approvals a on a.proposal_id = p.id
    left join users ap on ap.id = a.approved_by
    left join outbound_executions e on e.approval_id = a.id`;

const target = (id: string) => ({ entity: 'proposal', id });

@Injectable()
export class ProposalsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SettingsService) private readonly settings: SettingsService,
  ) {}

  /** Cada persona ve lo que puede aprobar y lo que ella misma propuso. */
  async list(viewer: User): Promise<Proposal[]> {
    const { rows } = await this.db.query<Proposal>(
      `${SELECT} where p.kind = any($1) or p.created_by = $2
        order by (p.state = 'pending') desc, p.created_at desc limit 100`,
      [visibleKinds(viewer), viewer.id],
    );
    return rows;
  }

  async get(viewer: User, id: string): Promise<Proposal> {
    return this.find(this.db, viewer, id);
  }

  /** Vía de las personas. La IA y las reglas propondrán por aquí con su origen. */
  async propose(actor: Actor & { user: User }, input: CreateProposal): Promise<Proposal> {
    return this.db.tx(async (q) => {
      const { rows } = await q.query<{ id: string }>(
        `insert into action_proposals (kind, origin, summary, payload, max_spend_minor, currency, state, created_by, expires_at)
         values ($1, 'human', $2, $3, $4, $5, 'pending', $6, now() + make_interval(mins => $7)) returning id`,
        [input.kind, input.summary, input.payload, input.maxSpendMinor ?? null, input.currency ?? null, actor.id, input.expiresInMinutes],
      );
      const id = rows[0]!.id;
      await this.audit.record(q, actor, 'propuesta.creada', target(id), { kind: input.kind });
      return this.find(q, actor.user, id);
    });
  }

  /** `seenHash` prueba que se aprueba exactamente lo que se mostró. */
  async approve(actor: Actor & { user: User }, id: string, seenHash: string): Promise<Proposal> {
    return this.db.tx(async (q) => {
      await this.settings.assertRunning(q);
      const p = await this.lock(q, actor.user, id);
      if (!canApprove(actor.user.role, p.kind)) throw new ForbiddenException('No puedes aprobar este tipo de operación');
      if (p.state !== 'pending') throw new ConflictException('La propuesta ya no está pendiente');
      if (p.expired) throw new ConflictException('La propuesta ha caducado');
      if (p.payloadHash !== seenHash) throw new ConflictException('El contenido no coincide con lo que viste. Recarga y revisa.');

      await q.query('insert into approvals (proposal_id, approved_hash, approved_by) values ($1, $2, $3)', [id, seenHash, actor.id]);
      await q.query(`update action_proposals set state = 'approved' where id = $1`, [id]);
      await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [EXECUTION_QUEUE, id]);
      await this.audit.record(q, actor, 'propuesta.aprobada', target(id), { kind: p.kind, hash: seenHash });
      return this.find(q, actor.user, id);
    });
  }

  async reject(actor: Actor & { user: User }, id: string, reason: string): Promise<Proposal> {
    return this.db.tx(async (q) => {
      const p = await this.lock(q, actor.user, id);
      if (!canApprove(actor.user.role, p.kind)) throw new ForbiddenException('No puedes rechazar este tipo de operación');
      if (p.state !== 'pending') throw new ConflictException('La propuesta ya no está pendiente');
      await q.query(`update action_proposals set state = 'rejected' where id = $1`, [id]);
      await this.audit.record(q, actor, 'propuesta.rechazada', target(id), { reason });
      return this.find(q, actor.user, id);
    });
  }

  /** Retirarla antes de que salga: quien la creó o quien podría aprobarla. */
  async cancel(actor: Actor & { user: User }, id: string): Promise<Proposal> {
    return this.db.tx(async (q) => {
      const p = await this.lock(q, actor.user, id);
      if (p.state !== 'pending' && p.state !== 'approved') throw new ConflictException('Ya no se puede retirar');
      await q.query(`update action_proposals set state = 'cancelled' where id = $1`, [id]);
      await this.audit.record(q, actor, 'propuesta.retirada', target(id));
      return this.find(q, actor.user, id);
    });
  }

  /** Cierra un resultado dudoso después de comprobarlo en el destino. */
  async resolve(actor: Actor & { user: User }, id: string, result: 'executed' | 'failed', note: string): Promise<Proposal> {
    return this.db.tx(async (q) => {
      const p = await this.lock(q, actor.user, id);
      if (!canApprove(actor.user.role, p.kind)) throw new ForbiddenException('No puedes resolver este tipo de operación');
      if (p.state !== 'unknown') throw new ConflictException('El resultado no está en duda');
      await q.query('update action_proposals set state = $2 where id = $1', [id, result]);
      await this.audit.record(q, actor, 'propuesta.resuelta', target(id), { result, note });
      return this.find(q, actor.user, id);
    });
  }

  private async find(q: Queryable, viewer: User, id: string): Promise<Proposal> {
    const { rows } = await q.query<Proposal>(`${SELECT} where p.id = $1 and (p.kind = any($2) or p.created_by = $3)`, [
      id,
      visibleKinds(viewer),
      viewer.id,
    ]);
    if (!rows[0]) throw new NotFoundException('Propuesta no encontrada');
    return rows[0];
  }

  private async lock(q: Queryable, viewer: User, id: string) {
    const { rows } = await q.query<Pick<Proposal, 'kind' | 'state' | 'payloadHash'> & { expired: boolean }>(
      `select kind, state, payload_hash "payloadHash", expires_at <= now() expired
         from action_proposals where id = $1 and (kind = any($2) or created_by = $3) for update`,
      [id, visibleKinds(viewer), viewer.id],
    );
    if (!rows[0]) throw new NotFoundException('Propuesta no encontrada');
    return rows[0];
  }
}

function visibleKinds(viewer: User): string[] {
  return (Object.keys(PROPOSAL_KINDS) as ProposalKind[]).filter((k) => canApprove(viewer.role, k));
}

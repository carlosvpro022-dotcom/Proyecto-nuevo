import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { canApprove, PROPOSAL_KINDS, type CreateProposal, type Proposal, type ProposalKind, type User } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { QUEUES } from '../jobs/queues.js';
import { SettingsService } from '../settings/settings.service.js';
import { obstacleOf } from './obstacles.js';

const SELECT = `
  select p.id, p.kind, p.origin, p.summary, p.payload, p.conversation_id "conversationId",
         (select coalesce(k.name, k.profile_name) from conversations v join contacts k on k.id = v.contact_id
           where v.id = p.conversation_id) "contactName", p.payload_hash "payloadHash",
         p.max_spend_minor "maxSpendMinor", p.currency, p.state,
         p.created_by "createdBy", c.name "createdByName",
         ap.name "approvedByName", a.approved_at "approvedAt",
         e.external_id "externalId", coalesce(e.error, p.cancel_reason) error,
         (select jsonb_build_object('sources', r.sources, 'missing', r.result -> 'missing', 'warnings', r.result -> 'warnings', 'suspicious', r.result -> 'suspicious')
            from ai_runs r where r.proposal_id = p.id and r.result is not null) basis,
         p.expires_at "expiresAt", p.created_at "createdAt"
    from action_proposals p
    left join users c on c.id = p.created_by
    left join approvals a on a.proposal_id = p.id
    left join users ap on ap.id = a.approved_by
    left join outbound_executions e on e.approval_id = a.id`;

/** Lo que la persona puede aprobar o propuso ella. Un asesor no entra en conversaciones ajenas. */
const VISIBLE = `(p.kind = any($1) or p.created_by = $2) and (p.conversation_id is null or $3 or exists (
  select 1 from conversations v where v.id = p.conversation_id and (v.assigned_to is null or v.assigned_to = $2)))`;
const visibility = (viewer: User) => [visibleKinds(viewer), viewer.id, viewer.role !== 'asesor'];

const target = (id: string) => ({ entity: 'proposal', id });

@Injectable()
export class ProposalsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SettingsService) private readonly settings: SettingsService,
  ) {}

  /** Lo escrito a mano en un chat ya se ve allí: aquí solo aparece si su resultado está en duda. */
  async list(viewer: User): Promise<Proposal[]> {
    const { rows } = await this.db.query<Proposal>(
      `${SELECT} where ${VISIBLE}
          and (p.conversation_id is null or (p.kind in ('whatsapp.mensaje', 'messenger.mensaje') and (p.origin <> 'human' or p.state = 'unknown')))
        order by (p.state in ('pending', 'approved')) desc, p.created_at desc limit 100`,
      visibility(viewer),
    );
    return rows;
  }

  /** Cuántas puede decidir, y de cuántas no se sabe si salieron. Cuenta lo mismo que enseña `list`. */
  async pending(viewer: User): Promise<{ approvals: number; unknown: number }> {
    const { rows } = await this.db.query<{ approvals: number; unknown: number }>(
      `select count(*) filter (where p.state = 'pending' and p.expires_at > now()) approvals, count(*) filter (where p.state = 'unknown') "unknown"
         from action_proposals p where p.state in ('pending', 'unknown') and p.kind = any($1) and ${VISIBLE}
          and (p.conversation_id is null or p.kind in ('whatsapp.mensaje', 'messenger.mensaje')) and (p.conversation_id is null or p.origin <> 'human' or p.state = 'unknown')`,
      visibility(viewer),
    );
    return rows[0]!;
  }

  /** Borradores que esperan en una conversación. */
  async drafts(viewer: User, conversationId: string): Promise<Proposal[]> {
    const { rows } = await this.db.query<Proposal>(
      `${SELECT} where ${VISIBLE} and p.conversation_id = $4 and p.state = 'pending' and p.expires_at > now() order by p.created_at`,
      [...visibility(viewer), conversationId],
    );
    return rows;
  }

  async get(viewer: User, id: string): Promise<Proposal> {
    return this.find(this.db, viewer, id);
  }

  /** Vía de las personas. Las reglas y la IA dejan las suyas desde el worker. */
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

      const obstacle = await obstacleOf(q, { id, ...p });
      if (obstacle && obstacle.code !== 'early') throw new ConflictException(obstacle);
      const publishAt = p.payload['publishAt'] as string | undefined;
      if (publishAt && !obstacle) throw new ConflictException('La hora programada ya ha pasado. Prepárala de nuevo.');

      await this.authorize(q, actor.id, id, seenHash, publishAt);
      await this.audit.record(q, actor, 'propuesta.aprobada', target(id), { kind: p.kind, hash: seenHash });
      return this.find(q, actor.user, id);
    });
  }

  /**
   * Una persona escribe en una conversación y pulsa «Enviar»: propone y aprueba
   * en el mismo acto, y queda registrado a su nombre. Usa la transacción de
   * quien llama, que ya comprobó la parada y bloqueó la conversación.
   */
  async sendNow(q: Queryable, actor: Actor, id: string, kind: ProposalKind, summary: string, payload: object): Promise<void> {
    const { rows } = await q.query<{ hash: string }>(
      `insert into action_proposals (id, kind, origin, summary, payload, state, created_by, expires_at)
       values ($1, $2, 'human', $3, $4, 'pending', $5, now() + interval '10 minutes') returning payload_hash hash`,
      [id, kind, summary, payload, actor.id],
    );
    await this.authorize(q, actor.id, id, rows[0]!.hash);
  }

  private async authorize(q: Queryable, personId: string, id: string, hash: string, runAt?: string): Promise<void> {
    await q.query('insert into approvals (proposal_id, approved_hash, approved_by) values ($1, $2, $3)', [id, hash, personId]);
    await q.query(`update action_proposals set state = 'approved' where id = $1`, [id]);
    await q.query('insert into jobs_outbox (queue, ref_id, run_at) values ($1, $2, coalesce($3, now()))', [QUEUES.executions, id, runAt ?? null]);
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
    const { rows } = await q.query<Proposal>(`${SELECT} where ${VISIBLE} and p.id = $4`, [...visibility(viewer), id]);
    if (!rows[0]) throw new NotFoundException('Propuesta no encontrada');
    return rows[0];
  }

  private async lock(q: Queryable, viewer: User, id: string) {
    const { rows } = await q.query<Pick<Proposal, 'kind' | 'origin' | 'state' | 'payload' | 'payloadHash'> & { expired: boolean }>(
      `select p.kind, p.origin, p.state, p.payload, p.payload_hash "payloadHash", p.expires_at <= now() expired
         from action_proposals p where ${VISIBLE} and p.id = $4 for update of p`,
      [...visibility(viewer), id],
    );
    if (!rows[0]) throw new NotFoundException('Propuesta no encontrada');
    return rows[0];
  }
}

function visibleKinds(viewer: User): string[] {
  return (Object.keys(PROPOSAL_KINDS) as ProposalKind[]).filter((k) => canApprove(viewer.role, k));
}

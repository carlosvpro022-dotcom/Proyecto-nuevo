import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type {
  createOpportunityInput, Opportunity, OpportunityDetail, opportunityQuery, pipelineInput, Stage, updateOpportunityInput, User,
} from '@nexus/contracts';
import type { z } from 'zod';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService } from '../audit/audit.service.js';
import { viewerParams, VISIBLE } from '../conversations/access.js';
import { ContactsService } from '../conversations/contacts.service.js';
import type { PersonActor } from '../conversations/conversations.service.js';
import { assertActive, businessCurrency, CURRENT, CURRENT_NAME } from './shared.js';

/** Un asesor ve las suyas y las que no tienen responsable. Usa $1 y $2. */
export const OWN = '($1::boolean or o.owner_id is null or o.owner_id = $2::uuid)';
const SELECT = `
  select o.id, o.title, jsonb_build_object('id', k.id, 'name', ${CURRENT_NAME}) contact, o.conversation_id "conversationId",
         (select channel from conversations where id = o.conversation_id) channel,
         jsonb_build_object('id', g.id, 'name', g.name) stage, o.state, o.value_minor "valueMinor", o.currency, o.source,
         case when u.id is null then null else jsonb_build_object('id', u.id, 'name', u.name) end owner,
         o.notes, o.lost_reason "lostReason", o.created_at "createdAt",
         (select max(at) from opportunity_events where opportunity_id = o.id) since,
         (select count(*) from tasks where opportunity_id = o.id and done_at is null) "openTasks"
    from opportunities o
    ${CURRENT('o')}
    join pipeline_stages g on g.id = o.stage_id
    left join users u on u.id = o.owner_id`;

@Injectable()
export class OpportunitiesService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ContactsService) private readonly contacts: ContactsService,
  ) {}

  async stages(): Promise<Stage[]> {
    return (await this.db.query<Stage>('select id, name from pipeline_stages where is_active order by position')).rows;
  }

  /** Guarda el embudo entero. Una etapa con oportunidades abiertas no se puede quitar. */
  async saveStages(actor: PersonActor, { stages }: z.infer<typeof pipelineInput>): Promise<Stage[]> {
    await this.db.tx(async (q) => {
      const { rows } = await q.query<Stage>('select id, name from pipeline_stages where is_active order by id for update');
      const kept = stages.flatMap((s) => (s.id ? [s.id] : []));
      if (new Set(kept).size !== kept.length || kept.some((id) => !rows.some((r) => r.id === id))) {
        throw new ConflictException('Otra persona cambió el embudo. Vuelve a cargarlo');
      }
      const gone = rows.filter((r) => !kept.includes(r.id));
      for (const g of gone) {
        const { rowCount } = await q.query(`select 1 from opportunities where stage_id = $1 and state = 'open'`, [g.id]);
        if (rowCount) throw new ConflictException(`«${g.name}» tiene ${rowCount} oportunidades abiertas: muévelas antes de quitarla`);
      }
      await q.query('update pipeline_stages set is_active = false where id = any($1)', [gone.map((g) => g.id)]);
      for (const [i, s] of stages.entries()) {
        if (s.id) await q.query('update pipeline_stages set name = $2, position = $3 where id = $1', [s.id, s.name, i]);
        else await q.query('insert into pipeline_stages (name, position) values ($1, $2)', [s.name, i]);
      }
      await this.audit.record(q, actor, 'embudo.modificado', null, { stages: stages.map((s) => s.name) });
    });
    return this.stages();
  }

  async list(viewer: User, f: z.infer<typeof opportunityQuery>): Promise<Opportunity[]> {
    const { rows } = await this.db.query<Opportunity>(
      `${SELECT} where ${OWN} and k.erased_at is null and ($3::text is null or o.state = $3) and ($4::uuid is null or k.id = $4)
          and (not $5 or o.owner_id = $2)
        order by o.created_at desc limit 500`,
      [...viewerParams(viewer), f.state ?? null, f.contactId ?? null, f.mine],
    );
    return rows;
  }

  async get(viewer: User, id: string): Promise<OpportunityDetail> {
    const o = await this.find(this.db, viewer, id);
    const { rows } = await this.db.query<OpportunityDetail['history'][number]>(
      `select g.name stage, e.state, u.name "byName", e.at from opportunity_events e
         join pipeline_stages g on g.id = e.stage_id join users u on u.id = e.by_user
        where e.opportunity_id = $1 order by e.id`,
      [id],
    );
    return { ...o, history: rows };
  }

  /** Desde una conversación, el contacto, el canal, el nombre y el responsable ya se conocen. */
  async create(actor: PersonActor, v: z.infer<typeof createOpportunityInput>): Promise<Opportunity> {
    return this.db.tx(async (q) => {
      let from: { contact: string; owner: string | null };
      if (v.conversationId) {
        const { rows } = await q.query<{ contact: string; owner: string | null }>(
          `select c.contact_id contact, c.assigned_to "owner" from conversations c join contacts k on k.id = c.contact_id
            where ${VISIBLE} and c.id = $3 and k.merged_into is null and k.erased_at is null`,
          [...viewerParams(actor.user), v.conversationId],
        );
        if (!rows[0]) throw new NotFoundException('Conversación no encontrada o asignada a otra persona');
        from = rows[0];
      } else from = { contact: v.contactId!, owner: null };
      const contact = await this.contacts.find(q, actor.user, from.contact);
      const stage = await this.firstStage(q);
      const { rows } = await q.query<{ id: string }>(
        `insert into opportunities (contact_id, conversation_id, title, stage_id, owner_id, created_by, updated_by)
         values ($1, $2, $3, $4, $5, $6, $6) returning id`,
        [contact.id, v.conversationId ?? null, v.title ?? contact.name.slice(0, 160), stage, from.owner ?? actor.id, actor.id],
      );
      const id = rows[0]!.id;
      await this.audit.record(q, actor, 'oportunidad.creada', { entity: 'opportunity', id });
      return this.find(q, null, id);
    });
  }

  async update(actor: PersonActor, id: string, v: z.infer<typeof updateOpportunityInput>): Promise<Opportunity> {
    return this.db.tx(async (q) => {
      const o = await this.lock(q, actor.user, id);
      if (v.stageId && v.stageId !== o.stage_id) {
        if (o.state !== 'open') throw new ConflictException('La oportunidad está cerrada');
        const { rowCount } = await q.query('select 1 from pipeline_stages where id = $1 and is_active for share', [v.stageId]);
        if (!rowCount) throw new ConflictException('Esa etapa ya no existe');
      }
      if (v.ownerId) await assertActive(q, v.ownerId);
      const currency = typeof v.valueMinor === 'number' ? await businessCurrency(q) : null;
      const has = (key: keyof typeof v) => v[key] !== undefined;
      await q.query(
        `update opportunities set title = coalesce($2, title), stage_id = coalesce($3, stage_id),
                value_minor = case when $4 then $5 else value_minor end, currency = case when $4 then $6 else currency end,
                source = coalesce($7, source), owner_id = case when $8 then $9 else owner_id end,
                notes = case when $10 then nullif($11, '') else notes end, updated_by = $12 where id = $1`,
        [
          id, v.title ?? null, v.stageId ?? null, has('valueMinor'), v.valueMinor ?? null, currency, v.source ?? null,
          has('ownerId'), v.ownerId ?? null, has('notes'), v.notes ?? null, actor.id,
        ],
      );
      await this.audit.record(q, actor, 'oportunidad.modificada', { entity: 'opportunity', id }, { fields: Object.keys(v) });
      return this.find(q, null, id);
    });
  }

  async lose(actor: PersonActor, id: string, reason: string): Promise<Opportunity> {
    return this.db.tx(async (q) => {
      const o = await this.lock(q, actor.user, id);
      if (o.state !== 'open') throw new ConflictException('La oportunidad ya está cerrada');
      await q.query(`update opportunities set state = 'lost', lost_reason = $2, updated_by = $3 where id = $1`, [id, reason, actor.id]);
      await this.audit.record(q, actor, 'oportunidad.perdida', { entity: 'opportunity', id });
      return this.find(q, null, id);
    });
  }

  async reopen(actor: PersonActor, id: string): Promise<Opportunity> {
    return this.db.tx(async (q) => {
      const o = await this.lock(q, actor.user, id);
      if (o.state === 'won') throw new ConflictException('Tiene una venta: para reabrirla hay que anular la venta');
      if (o.state === 'lost') await this.open(q, actor, id);
      return this.find(q, null, id);
    });
  }

  /** Vuelve a la etapa donde estaba o, si ya no existe, a la primera. */
  async open(q: Queryable, actor: PersonActor, id: string): Promise<void> {
    await q.query(
      `update opportunities o set state = 'open', lost_reason = null, updated_by = $2,
              stage_id = case when (select is_active from pipeline_stages where id = o.stage_id) then o.stage_id else $3 end where id = $1`,
      [id, actor.id, await this.firstStage(q)],
    );
    await this.audit.record(q, actor, 'oportunidad.reabierta', { entity: 'opportunity', id });
  }

  async lock(q: Queryable, viewer: User, id: string) {
    const { rows } = await q.query<{ contact_id: string; stage_id: string; state: Opportunity['state']; owner_id: string | null; source: Opportunity['source'] }>(
      `select o.contact_id, o.stage_id, o.state, o.owner_id, o.source from opportunities o join contacts k on k.id = o.contact_id
        where ${OWN} and o.id = $3 and k.erased_at is null for update of o`,
      [...viewerParams(viewer), id],
    );
    if (!rows[0]) throw new NotFoundException('Oportunidad no encontrada o de otra persona');
    return rows[0];
  }

  private async firstStage(q: Queryable): Promise<string> {
    return (await q.query<{ id: string }>('select id from pipeline_stages where is_active order by position limit 1 for share')).rows[0]!.id;
  }

  /** Sin `viewer`, para devolver lo que quien pregunta acaba de cambiar. */
  private async find(q: Queryable, viewer: User | null, id: string): Promise<Opportunity> {
    const params = viewer ? viewerParams(viewer) : [true, null];
    const { rows } = await q.query<Opportunity>(`${SELECT} where ${OWN} and k.erased_at is null and o.id = $3`, [...params, id]);
    if (!rows[0]) throw new NotFoundException('Oportunidad no encontrada o de otra persona');
    return rows[0];
  }
}

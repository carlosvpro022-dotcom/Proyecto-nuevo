import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  DRIFT_FIELDS, financialObstacle, type AdPayload, type AdPiece, type Campaign, type CampaignAction, type CampaignInput, type CampaignState, type Drift, type ProposalKind,
  type Recommendation, type Targeting,
} from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { obstacleOf } from '../approvals/obstacles.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { expectedOf, type Snapshot } from './ads.mapping.js';

const OPEN = `p.kind like 'anuncio.%' and p.payload ->> 'campaignId' = c.id::text and p.state in ('pending', 'approved', 'executing', 'unknown')`;
const TITLES = { crear: 'Crear en pausa', activar: 'Activar', pausar: 'Pausar', presupuesto: 'Cambiar el presupuesto de' } as const;
const target = (id: string) => ({ entity: 'ad_campaign', id });

interface Row {
  id: string;
  name: string;
  destination: AdPayload['destination'];
  isFinancial: boolean;
  placements: AdPayload['placements'];
  budgetMinor: number;
  currency: string;
  startsAt: Date;
  endsAt: Date;
  state: CampaignState;
  externalId: string | null;
  adsetId: string | null;
  drift: Drift[];
  observed: Snapshot | null;
  isOpen: boolean;
  audience: { name: string; targeting: Targeting };
  ads: AdPiece[];
}

/** Prepara campañas. Nada de lo que hay aquí escribe en Meta: cada paso es una propuesta por aprobar. */
@Injectable()
export class CampaignsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(): Promise<Campaign[]> {
    const { rows } = await this.db.query<Campaign>(
      `select c.id, c.name, c.strategy_id "strategyId", s.name "strategyName", c.audience_id "audienceId", u.name "audienceName", c.destination, c.is_financial "isFinancial",
              c.placements, c.budget_minor "budgetMinor", c.currency, c.starts_at "startsAt", c.ends_at "endsAt", c.state, c.external_id "externalId", c.drift,
              c.observed_at "observedAt", c.last_error "lastError",
              c.adset_external_id is not null and not exists (select 1 from ads where campaign_id = c.id and external_id is null) "isLinked",
              (select jsonb_agg(jsonb_build_object('adId', a.id, 'creativeId', k.id, 'name', k.name, 'headline', k.headline, 'body', k.body, 'description', k.description,
                        'fileId', k.file_id, 'review', a.review, 'previewUrl', a.preview_url) order by a.position) from ads a join creatives k on k.id = a.creative_id where a.campaign_id = c.id) ads,
              (select coalesce(jsonb_agg(p.id), '[]') from action_proposals p where ${OPEN}) open
         from ad_campaigns c join audiences u on u.id = c.audience_id left join strategies s on s.id = c.strategy_id
        order by (c.state = 'gone'), c.created_at desc limit 200`,
    );
    return rows;
  }

  async save(actor: Actor, id: string | null, v: CampaignInput): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      const { rows: known } = await q.query<{ currency: string | null; audience: Targeting | null; creatives: number; strategy: boolean }>(
        `select (select data ->> 'currency' from meta_cache where key = 'ads') currency, (select targeting from audiences where id = $1 and is_active) audience,
                (select count(*) from creatives where id = any($2) and is_active) creatives, $3::uuid is null or exists (select 1 from strategies where id = $3) strategy`,
        [v.audienceId, v.creativeIds, v.strategyId],
      );
      const k = known[0]!;
      if (!k.currency) throw new ConflictException('La cuenta publicitaria no está conectada');
      if (!k.audience || k.creatives !== v.creativeIds.length || !k.strategy) throw new BadRequestException('Falta algo de lo elegido, o está retirado. Recarga y revisa');
      const obstacle = v.isFinancial ? financialObstacle(k.audience) : null;
      if (obstacle) throw new BadRequestException(obstacle);
      const values = [
        v.name, v.strategyId, v.audienceId, v.destination, v.isFinancial, v.placements, v.budgetMinor, k.currency, minute(v.startsAt), minute(v.endsAt),
      ];
      const { rows } = id
        ? await q.query<{ id: string }>(
            `update ad_campaigns set name = $1, strategy_id = $2, audience_id = $3, destination = $4, is_financial = $5, placements = $6, budget_minor = $7, currency = $8,
                    starts_at = $9, ends_at = $10, last_error = null where id = $11 and state = 'draft' returning id`,
            [...values, id],
          )
        : await q.query<{ id: string }>(
            `insert into ad_campaigns (name, strategy_id, audience_id, destination, is_financial, placements, budget_minor, currency, starts_at, ends_at, created_by)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
            [...values, actor.id],
          );
      if (!rows[0]) throw new ConflictException('Solo se cambia una campaña en borrador');
      const campaign = rows[0].id;
      await q.query('delete from ads where campaign_id = $1', [campaign]);
      for (const [i, creative] of v.creativeIds.entries()) await q.query('insert into ads (campaign_id, creative_id, position) values ($1, $2, $3)', [campaign, creative, i]);
      await this.audit.record(q, actor, id ? 'campana.modificada' : 'campana.creada', target(campaign), { name: v.name, budgetMinor: v.budgetMinor });
      return { id: campaign };
    });
  }

  async remove(actor: Actor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      const { rowCount } = await q.query(`delete from ad_campaigns where id = $1 and state = 'draft' and external_id is null`, [id]);
      if (!rowCount) throw new ConflictException('Solo se borra una campaña en borrador');
      await this.audit.record(q, actor, 'campana.borrada', target(id));
      return { ok: true };
    });
  }

  async propose(actor: Actor, id: string, v: CampaignAction): Promise<{ id: string }> {
    return this.db.tx((q) => this.prepare(q, actor, id, v));
  }

  private async prepare(q: Queryable, actor: Actor, id: string, v: CampaignAction): Promise<{ id: string }> {
    const c = await this.lock(q, id);
    if (c.isOpen) throw new ConflictException('Ya hay algo por decidir sobre esta campaña. Resuélvelo antes');
    const { rows } = await q.query<{ country: string | null; timeZone: string; pageName: string | null }>(
      `select country, ad_time_zone() "timeZone", (select data ->> 'pageName' from meta_cache where key = 'ads') "pageName" from business_profile`,
    );
    const b = rows[0]!;
    if (!b.country) throw new ConflictException('Falta el país del negocio: lo indica el propietario en Configuración');
    const changing = v.action === 'presupuesto';
    const payload: AdPayload = {
      campaignId: id, name: c.name, destination: c.destination, isFinancial: c.isFinancial, country: b.country, timeZone: b.timeZone, pageName: b.pageName, audience: c.audience,
      placements: c.placements, budgetMinor: changing ? v.budgetMinor : c.budgetMinor, startsAt: c.startsAt.toISOString(), endsAt: changing ? minute(v.endsAt).toISOString() : c.endsAt.toISOString(),
      ads: c.ads, ...(c.externalId ? { target: c.externalId } : {}), ...(c.adsetId ? { adset: c.adsetId } : {}),
      ...(changing ? { before: { budgetMinor: c.budgetMinor, endsAt: c.endsAt.toISOString() } } : {}),
    };
    if (v.action === 'crear') {
      if (c.state !== 'draft') throw new ConflictException('La campaña ya no es un borrador');
      const obstacle = c.isFinancial ? financialObstacle(c.audience.targeting) : null;
      if (obstacle) throw new ConflictException(obstacle);
      await q.query(`update ad_campaigns set state = 'proposed', expected = $2, last_error = null, changed_at = clock_timestamp() where id = $1`, [id, { ...expectedOf(payload) }]);
    }
    const kind = `anuncio.${v.action}` satisfies ProposalKind;
    const spends = v.action !== 'pausar';
    const { rows: made } = await q.query<{ id: string }>(
      `insert into action_proposals (kind, origin, summary, payload, max_spend_minor, currency, state, created_by, expires_at)
       values ($1, 'human', $2, $3, $4, $5, 'pending', $6, now() + interval '7 days') returning id`,
      [kind, `${TITLES[v.action]} «${c.name}»`, payload, spends ? payload.budgetMinor : null, spends ? c.currency : null, actor.id],
    );
    const proposal = made[0]!.id;
    // Lo que no podría aprobarse no llega a proponerse.
    const obstacle = await obstacleOf(q, { id: proposal, kind, origin: 'human', payload: {} });
    if (obstacle) throw new ConflictException(obstacle);
    await this.audit.record(q, actor, 'propuesta.creada', { entity: 'proposal', id: proposal }, { kind });
    return { id: proposal };
  }

  /** Da por bueno lo que alguien cambió en Meta. No escribe allí: pone al día lo que se espera. */
  async accept(actor: Actor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      const c = await this.lock(q, id);
      const o = c.observed;
      if (!c.drift.length || !o) throw new ConflictException('No hay diferencias que aceptar');
      if (c.isOpen) throw new ConflictException('Hay algo por decidir sobre esta campaña. Resuélvelo antes');
      const fixed = c.drift.filter((d) => ['placements', 'audience', 'gone'].includes(d.field) || (d.field === 'budget' && o.budget === null) || (d.field === 'end' && !o.end));
      if (fixed.length) throw new ConflictException(`Esto no se puede dar por bueno, hay que corregirlo en Meta: ${fixed.map((d) => DRIFT_FIELDS[d.field].toLowerCase()).join(', ')}`);
      await q.query(
        `update ad_campaigns set expected = $2, drift = '[]', state = case when $3 = 'ACTIVE' then 'active' else 'paused' end, budget_minor = $4, ends_at = $5,
                starts_at = coalesce($6, starts_at), paused_at = case when $3 <> 'ACTIVE' and state = 'active' then now() else paused_at end, changed_at = clock_timestamp() where id = $1`,
        [id, { ...o }, o.status, o.budget, o.end, o.start],
      );
      await this.audit.record(q, actor, 'campana.cambio_aceptado', target(id), { drift: c.drift });
      return { ok: true };
    });
  }

  // ─── Recomendaciones ───

  async recommendations(): Promise<Recommendation[]> {
    const { rows } = await this.db.query<Recommendation>(
      `select r.id, r.campaign_id "campaignId", c.name "campaignName", r.action, r.budget_minor "budgetMinor", c.currency, r.title, r.data, r.reason, r.effect, r.origin, r.state, r.created_at "createdAt"
         from ad_recommendations r left join ad_campaigns c on c.id = r.campaign_id order by (r.state = 'open') desc, r.created_at desc limit 50`,
    );
    return rows;
  }

  /** Convierte la recomendación en una propuesta, que después alguien tiene que aprobar. */
  async follow(actor: Actor, id: string): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      const r = await this.openRecommendation(q, id);
      if (r.action === 'revisar' || !r.campaignId) throw new ConflictException('Esta recomendación no lleva una operación que preparar');
      const proposal = await this.prepare(q, actor, r.campaignId, r.action === 'pausar' ? { action: 'pausar' } : { action: 'presupuesto', budgetMinor: r.budgetMinor!, endsAt: r.endsAt.toISOString() });
      await q.query(`update ad_recommendations set state = 'prepared', proposal_id = $2 where id = $1`, [id, proposal.id]);
      return proposal;
    });
  }

  async dismiss(actor: Actor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      await this.openRecommendation(q, id);
      await q.query(`update ad_recommendations set state = 'dismissed' where id = $1`, [id]);
      await this.audit.record(q, actor, 'recomendacion.descartada', { entity: 'ad_recommendation', id });
      return { ok: true };
    });
  }

  private async openRecommendation(q: Queryable, id: string) {
    const { rows } = await q.query<{ action: Recommendation['action']; budgetMinor: number | null; campaignId: string | null; endsAt: Date }>(
      `select r.action, r.budget_minor "budgetMinor", r.campaign_id "campaignId", c.ends_at "endsAt" from ad_recommendations r left join ad_campaigns c on c.id = r.campaign_id
        where r.id = $1 and r.state = 'open' for update of r`,
      [id],
    );
    if (!rows[0]) throw new NotFoundException('Esa recomendación ya se atendió');
    return rows[0];
  }

  private async lock(q: Queryable, id: string): Promise<Row> {
    const { rows } = await q.query<Row>(
      `select c.id, c.name, c.destination, c.is_financial "isFinancial", c.placements, c.budget_minor "budgetMinor", c.currency, c.starts_at "startsAt", c.ends_at "endsAt", c.state,
              c.external_id "externalId", c.adset_external_id "adsetId", c.drift, c.observed, exists (select 1 from action_proposals p where ${OPEN}) "isOpen",
              (select jsonb_build_object('name', name, 'targeting', targeting) from audiences where id = c.audience_id) audience,
              (select jsonb_agg(jsonb_build_object('adId', a.id, 'name', k.name, 'headline', k.headline, 'body', k.body, 'description', k.description, 'fileId', k.file_id,
                        'previewUrl', a.preview_url) order by a.position) from ads a join creatives k on k.id = a.creative_id where a.campaign_id = c.id) ads
         from ad_campaigns c where c.id = $1 for update of c`,
      [id],
    );
    if (!rows[0]) throw new NotFoundException('Esa campaña ya no existe');
    return rows[0];
  }
}

/** Meta trabaja en segundos; el minuto basta y se compara sin sorpresas. */
const minute = (v: string) => new Date(Math.floor(Date.parse(v) / 60_000) * 60_000);

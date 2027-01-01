import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  mediaKind, type Audience, type AudienceInput, type CapsInput, type Creative, type CreativeInput, type LookupInput, type LookupItem, type MarketingOverview,
  type Strategy, type StrategyInput,
} from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { QUEUES } from '../jobs/queues.js';

/** Meta admite más, pero ninguna foto de anuncio lo necesita. */
const IMAGES = ['image/jpeg', 'image/png'];

/** Lo que se decide antes de una campaña: topes, estrategia, públicos y creatividades. Nada de esto sale a Meta. */
@Injectable()
export class PlansService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async overview(): Promise<MarketingOverview> {
    const { rows } = await this.db.query<MarketingOverview>(
      `select (select data - 'outside' from meta_cache where key = 'ads') connection,
              (select synced_at from meta_cache where key = 'ads') "syncedAt",
              coalesce((select data -> 'outside' from meta_cache where key = 'ads'), '[]') outside,
              (select jsonb_build_object('dailyMinor', daily_minor, 'monthlyMinor', monthly_minor, 'campaignMinor', campaign_minor, 'currency', currency)
                 from (select 1) x left join spend_limits on scope = 'anuncios') caps,
              jsonb_build_object('committedMinor', ad_month(date_trunc('month', today)::date),
                'spentMinor', (select coalesce(sum(spend_minor), 0) from ad_account_daily where day >= date_trunc('month', today))) "month",
              jsonb_build_object('paceMinor', ad_day(today)) today
         from (select (now() at time zone ad_time_zone())::date today) t`,
    );
    return rows[0]!;
  }

  async setCaps(actor: Actor, v: CapsInput): Promise<MarketingOverview> {
    await this.db.tx(async (q) => {
      const { rows } = await q.query<{ currency: string | null }>(`select data ->> 'currency' currency from meta_cache where key = 'ads'`);
      const currency = rows[0]?.currency;
      if (!currency) throw new ConflictException('Conecta antes la cuenta publicitaria: los topes van en su moneda');
      await q.query(
        `insert into spend_limits (scope, daily_minor, monthly_minor, campaign_minor, currency, changed_by, changed_at) values ('anuncios', $1, $2, $3, $4, $5, now())
         on conflict (scope) do update set daily_minor = $1, monthly_minor = $2, campaign_minor = $3, currency = $4, changed_by = $5, changed_at = now()`,
        [v.dailyMinor, v.monthlyMinor, v.campaignMinor, currency, actor.id],
      );
      await this.audit.record(q, actor, 'anuncios.topes', null, { ...v, currency });
    });
    return this.overview();
  }

  // ─── Estrategia ───

  async strategies(): Promise<Strategy[]> {
    return (await this.db.query<Strategy>(
      `select s.id, s.name, s.body, s.sources, s.version, s.updated_at "updatedAt", u.name "updatedByName" from strategies s join users u on u.id = s.updated_by order by s.updated_at desc`,
    )).rows;
  }

  async saveStrategy(actor: Actor, id: string | null, v: StrategyInput): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      const { rows } = id
        ? await q.query<{ id: string }>(`update strategies set name = $1, body = $2, updated_by = $3, version = version + 1, updated_at = now() where id = $4 returning id`, [v.name, v.body, actor.id, id])
        : await q.query<{ id: string }>(
            `insert into strategies (name, body, updated_by, sources)
             values ($1, $2, $3, coalesce((select sources from ai_runs where id = $4 and task = 'investigar' and state = 'done'), '[]')) returning id`,
            [v.name, v.body, actor.id, v.runId ?? null],
          );
      if (!rows[0]) throw new NotFoundException('Esa estrategia ya no existe');
      await this.audit.record(q, actor, id ? 'estrategia.modificada' : 'estrategia.creada', { entity: 'strategy', id: rows[0].id }, { name: v.name });
      return rows[0];
    });
  }

  // ─── Públicos ───

  async audiences(): Promise<Audience[]> {
    return (await this.db.query<Audience>('select id, name, targeting, reach, is_active "isActive" from audiences order by is_active desc, name')).rows;
  }

  async saveAudience(actor: Actor, id: string | null, v: AudienceInput): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      if (id) await this.assertUnused(q, 'audience', id, v.targeting);
      const { rows } = id
        ? await q.query<{ id: string }>(
            'update audiences set name = $1, reach = case when targeting = $2 then reach end, targeting = $2, is_active = $3 where id = $4 returning id',
            [v.name, v.targeting, v.isActive, id],
          )
        : await q.query<{ id: string }>('insert into audiences (name, targeting, is_active, created_by) values ($1, $2, $3, $4) returning id', [v.name, v.targeting, v.isActive, actor.id]);
      if (!rows[0]) throw new NotFoundException('Ese público ya no existe');
      await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.lookups, rows[0].id]);
      await this.audit.record(q, actor, id ? 'publico.modificado' : 'publico.creado', { entity: 'audience', id: rows[0].id }, { name: v.name });
      return rows[0];
    });
  }

  async lookup(v: LookupInput): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      await q.query(`delete from meta_lookups where created_at < now() - interval '1 day'`);
      const { rows } = await q.query<{ id: string }>('insert into meta_lookups (kind, query) values ($1, $2) returning id', [v.kind, v.query]);
      await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.lookups, rows[0]!.id]);
      return rows[0]!;
    });
  }

  async lookupResult(id: string): Promise<{ items: LookupItem[] | null; error: string | null }> {
    const { rows } = await this.db.query<{ items: LookupItem[] | null; error: string | null }>('select result items, error from meta_lookups where id = $1', [id]);
    if (!rows[0]) throw new NotFoundException('Vuelve a buscar');
    return rows[0];
  }

  // ─── Creatividades ───

  async creatives(): Promise<Creative[]> {
    return (await this.db.query<Creative>(
      'select id, name, headline, body, description, file_id "fileId", is_active "isActive" from creatives order by is_active desc, created_at desc',
    )).rows;
  }

  async saveCreative(actor: Actor, id: string | null, v: CreativeInput): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      const { rows: file } = await q.query<{ mime: string }>(
        `select mime from files f where id = $1 and state = 'ready' and (created_by = $2 or exists (select 1 from creatives c where c.file_id = f.id))`,
        [v.fileId, actor.id],
      );
      if (!file[0] || !IMAGES.includes(file[0].mime) || mediaKind(file[0].mime).kind !== 'image') throw new BadRequestException('Elige una foto JPG o PNG');
      if (id) await this.assertUnused(q, 'creative', id, { headline: v.headline, body: v.body, description: v.description, fileId: v.fileId });
      const values = [v.name, v.headline, v.body, v.description, v.fileId, v.isActive];
      const { rows } = id
        ? await q.query<{ id: string }>('update creatives set name = $1, headline = $2, body = $3, description = $4, file_id = $5, is_active = $6 where id = $7 returning id', [...values, id])
        : await q.query<{ id: string }>('insert into creatives (name, headline, body, description, file_id, is_active, created_by) values ($1, $2, $3, $4, $5, $6, $7) returning id', [...values, actor.id]);
      if (!rows[0]) throw new NotFoundException('Esa creatividad ya no existe');
      await this.audit.record(q, actor, id ? 'creatividad.modificada' : 'creatividad.creada', { entity: 'creative', id: rows[0].id }, { name: v.name });
      return rows[0];
    });
  }

  /** Lo que ya se aprobó en una campaña no cambia por debajo: se hace otro. El nombre y retirarlo, sí. */
  private async assertUnused(q: Queryable, what: 'audience' | 'creative', id: string, next: object): Promise<void> {
    const sql = what === 'audience'
      ? `select 1 from audiences x where id = $1 and targeting <> $2 and exists (select 1 from ad_campaigns c where c.audience_id = x.id and c.state <> 'draft')`
      : `select 1 from creatives x where id = $1 and jsonb_build_object('headline', headline, 'body', body, 'description', description, 'fileId', file_id) <> $2
          and exists (select 1 from ads a join ad_campaigns c on c.id = a.campaign_id where a.creative_id = x.id and c.state <> 'draft')`;
    if ((await q.query(sql, [id, next])).rowCount) throw new ConflictException('Ya se usa en una campaña: crea uno nuevo con los cambios');
  }
}

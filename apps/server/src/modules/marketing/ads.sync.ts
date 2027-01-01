import { Inject, Injectable } from '@nestjs/common';
import { moneyText, type AdsConnection } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { ExecutionService } from '../approvals/execution.service.js';
import { GraphReader } from '../meta/graph.reader.js';
import { CAMPAIGN_FIELDS, driftOf, isNamed, minorOf, observedOf, type RemoteCampaign, type Snapshot } from './ads.mapping.js';

/** Meta corrige sus cifras hasta 28 días después. */
const INSIGHT_DAYS = 28;
const CHATS = 'onsite_conversion.messaging_conversation_started_7d';

interface Local {
  id: string;
  name: string;
  state: string;
  externalId: string | null;
  expected: Snapshot | null;
  currency: string;
  executionId: string | null;
}
interface Insight {
  ad_id?: string;
  ad_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  clicks?: string;
  actions?: Array<{ action_type?: string; value?: string }>;
  date_start?: string;
}

/** Lee la cuenta publicitaria: cómo está cada campaña y cuánto ha gastado. Nunca corrige nada en Meta. */
@Injectable()
export class AdsSync {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(GraphReader) private readonly graph: GraphReader,
    @Inject(ExecutionService) private readonly executions: ExecutionService,
  ) {}

  async run(): Promise<void> {
    const ads = this.graph.config.ads;
    if (!ads) return this.report({ connected: false, error: null });
    try {
      const a = await this.graph.get<{ name?: string; currency: string; timezone_name: string; account_status?: number }>('ads', ads.account, {
        fields: 'name,currency,timezone_name,account_status',
      });
      const page = await this.graph.get<{ name?: string }>('page', this.graph.config.page!.id, { fields: 'name' });
      await this.report({ connected: true, active: a.account_status === 1, name: a.name ?? null, currency: a.currency, timeZone: a.timezone_name, pageName: page.name ?? null });
      await this.insights(ads.account, a.currency, a.timezone_name);
      await this.campaigns(ads.account, a.timezone_name);
      await this.recommend();
      await this.report({ error: null });
    } catch (error) {
      await this.report({ connected: true, error: (error as Error).message.slice(0, 300) });
    }
  }

  private async campaigns(account: string, timeZone: string): Promise<void> {
    const startedAt = (await this.db.query<{ now: Date }>('select clock_timestamp() now')).rows[0]!.now;
    const remote = await this.graph.list<RemoteCampaign>('ads', `${account}/campaigns`, { fields: CAMPAIGN_FIELDS, limit: '50' }, 500);
    const { rows: local } = await this.db.query<Local>(
      `select c.id, c.name, c.state, c.external_id "externalId", c.expected, c.currency,
              (select e.id from action_proposals p join approvals a on a.proposal_id = p.id join outbound_executions e on e.approval_id = a.id
                where p.kind = 'anuncio.crear' and p.payload ->> 'campaignId' = c.id::text and p.state = 'unknown' order by p.created_at desc limit 1) "executionId"
         from ad_campaigns c where c.expected is not null and c.state <> 'gone'`,
    );
    for (const c of local) {
      const found = remote.find((r) => r.id === c.externalId) ?? (c.externalId ? undefined : remote.find((r) => isNamed(r.name, c.id)));
      if (found && !c.externalId) {
        // Se creó, aunque su respuesta se perdiera.
        if (c.executionId) await this.db.tx((q) => this.executions.confirm(q, c.executionId!, found.id));
        else if (c.state === 'paused') await this.db.query('update ad_campaigns set external_id = $2 where id = $1 and external_id is null', [c.id, found.id]);
        else continue;
      }
      if (found) await this.save(c, found, timeZone, startedAt);
      else if (c.externalId) await this.missing(c, startedAt);
    }
    const ours = new Set(local.map((c) => c.externalId));
    await this.report({
      outside: remote.filter((r) => !ours.has(r.id) && !local.some((c) => isNamed(r.name, c.id))).slice(0, 100)
        .map((r) => ({ id: r.id, name: r.name ?? r.id, status: r.status ?? '' })),
    });
  }

  private async save(c: Local, r: RemoteCampaign, timeZone: string, startedAt: Date): Promise<void> {
    const observed = observedOf(r);
    const { rows: pieces } = await this.db.query<{ id: string }>('select id from ads where campaign_id = $1', [c.id]);
    const ads = r.ads?.data ?? [];
    const linked = pieces.map((p) => ({ id: p.id, remote: ads.find((a) => isNamed(a.name, p.id)) }));
    const complete = r.adsets?.data?.length === 1 && linked.every((l) => l.remote);
    // La primera vez que se ve entera, así es como debe seguir.
    const expected: Snapshot = c.expected!.ads === null && complete ? { ...c.expected!, ads: observed.ads, start: observed.start } : c.expected!;
    const drift = driftOf(expected, observed, c.currency, timeZone);
    const previews = new Map<string, string>();
    for (const l of linked) {
      const url = l.remote?.creative?.id && (await this.preview(l.remote.creative.id));
      if (url) previews.set(l.id, url);
    }
    await this.db.tx(async (q) => {
      const { rowCount } = await q.query(
        `update ad_campaigns set adset_external_id = coalesce(adset_external_id, $2), expected = $3, observed = $4, drift = $5, observed_at = now()
          where id = $1 and changed_at < $6`,
        [c.id, complete ? r.adsets!.data![0]!.id : null, expected, { ...observed }, JSON.stringify(drift), startedAt],
      );
      // Se acaba de crear o de cambiar mientras leíamos: lo verá la próxima lectura.
      if (!rowCount) return;
      for (const l of linked) {
        if (!l.remote) continue;
        await q.query('update ads set external_id = $2, review = $3, preview_url = coalesce($4, preview_url) where id = $1', [
          l.id, l.remote.id, l.remote.effective_status ?? null, previews.get(l.id) ?? null,
        ]);
      }
    });
  }

  /** La lista no trae lo borrado ni lo archivado: se pregunta por ella antes de darla por desaparecida. */
  private async missing(c: Local, startedAt: Date): Promise<void> {
    const r = await this.graph.get<RemoteCampaign>('ads', c.externalId!, { fields: 'id,status' }).catch(() => null);
    if (!r?.status || !['DELETED', 'ARCHIVED'].includes(r.status)) return;
    await this.db.query(
      `update ad_campaigns set state = 'gone', observed = coalesce(observed, '{}') || $2, observed_at = now(), paused_at = now(), drift = $3 where id = $1 and changed_at < $4`,
      [c.id, { status: r.status }, JSON.stringify([{ field: 'gone', expected: 'en la cuenta', found: r.status === 'DELETED' ? 'borrada en Meta' : 'archivada en Meta' }]), startedAt],
    );
  }

  /** El anuncio pintado por Meta. Si no lo da, queda el dibujo propio. */
  private async preview(creativeId: string): Promise<string | null> {
    const r = await this.graph.get<{ data?: Array<{ body?: string }> }>('ads', `${creativeId}/previews`, { ad_format: 'MOBILE_FEED_STANDARD' }).catch(() => null);
    const src = /src="([^"]+)"/.exec(r?.data?.[0]?.body ?? '')?.[1]?.replaceAll('&amp;', '&');
    return src && /^https:\/\/(?:www|business)\.facebook\.com\//.test(src) ? src : null;
  }

  private async insights(account: string, currency: string, timeZone: string): Promise<void> {
    const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(d);
    const [since, until] = [day(new Date(Date.now() - INSIGHT_DAYS * 86_400_000)), day(new Date())];
    const query = (level: string, fields: string) => ({ level, fields, time_increment: '1', time_range: JSON.stringify({ since, until }), limit: '500' });
    const rows = await this.graph.list<Insight>('ads', `${account}/insights`, query('ad', 'ad_id,ad_name,campaign_id,campaign_name,spend,impressions,reach,clicks,actions'), 50_000);
    const totals = await this.graph.list<Insight>('ads', `${account}/insights`, query('account', 'spend'), 1_000);
    await this.db.tx(async (q) => {
      const values = rows.filter((r) => r.ad_id && r.campaign_id && r.date_start).map((r) => ({
        ad: r.ad_id, campaign: r.campaign_id, day: r.date_start, ad_name: r.ad_name ?? null, campaign_name: r.campaign_name ?? null, spend: minorOf(r.spend, currency),
        impressions: Number(r.impressions ?? 0), reach: Number(r.reach ?? 0), clicks: Number(r.clicks ?? 0), chats: Number(r.actions?.find((x) => x.action_type === CHATS)?.value ?? 0),
      }));
      // Lo que Meta ya no cuenta deja de contarse.
      await q.query('delete from ad_insights_daily where day between $1 and $2', [since, until]);
      await q.query(
        `insert into ad_insights_daily (ad_external_id, campaign_external_id, day, ad_name, campaign_name, spend_minor, impressions, reach, clicks, conversations)
         select ad, campaign, day, ad_name, campaign_name, spend, impressions, reach, clicks, chats
           from jsonb_to_recordset($1) x(ad text, campaign text, day date, ad_name text, campaign_name text, spend bigint, impressions bigint, reach bigint, clicks bigint, chats bigint)
         on conflict do nothing`,
        [JSON.stringify(values)],
      );
      await q.query(
        `insert into ad_account_daily (day, spend_minor)
         select d::date, coalesce((select (x ->> 'spend')::bigint from jsonb_array_elements($3::jsonb) x where (x ->> 'day')::date = d::date), 0)
           from generate_series($1::date, $2::date, interval '1 day') d
         on conflict (day) do update set spend_minor = excluded.spend_minor, updated_at = now()`,
        [since, until, JSON.stringify(totals.filter((t) => t.date_start).map((t) => ({ day: t.date_start, spend: minorOf(t.spend, currency) })))],
      );
    });
  }

  /** Avisos sin IA, con las cifras delante. Ninguno hace nada por su cuenta. */
  private async recommend(): Promise<void> {
    const { rows } = await this.db.query<{ id: string; budget: number; currency: string; spent: number; chats: number; arrivals: number; rejected: string[] | null }>(
      `select c.id, c.budget_minor budget, c.currency, coalesce(i.spent, 0) spent, coalesce(i.chats, 0) chats,
              (select count(distinct t.contact_id) from attribution_touches t join ads a on a.external_id = t.ad_external_id where a.campaign_id = c.id) arrivals,
              (select array_agg(k.name) from ads a join creatives k on k.id = a.creative_id where a.campaign_id = c.id and a.review = 'DISAPPROVED') rejected
         from ad_campaigns c left join lateral (select sum(spend_minor)::bigint spent, sum(conversations)::bigint chats from ad_insights_daily where campaign_external_id = c.external_id) i on true
        where c.state in ('active', 'paused') and c.external_id is not null and c.ends_at > now()`,
    );
    for (const c of rows) {
      const spent = `Gastado: ${moneyText(c.spent, c.currency)} de ${moneyText(c.budget, c.currency)}`;
      if (c.rejected) {
        await this.suggest(c.id, 'rechazado', 'revisar', 'Meta ha rechazado un anuncio', c.rejected.map((n) => `Anuncio rechazado: ${n}`),
          'Un anuncio rechazado no se muestra. El motivo está en el administrador de anuncios de Meta.', 'Con otra creatividad en una campaña nueva, el anuncio podría volver a mostrarse.');
      }
      if (c.spent * 2 >= c.budget && !c.chats && !c.arrivals) {
        await this.suggest(c.id, 'sin_llegadas', 'pausar', 'Gasta y no trae conversaciones', [spent, 'Conversaciones según Meta: 0', 'Personas llegadas desde el anuncio: 0'],
          'Ha gastado al menos la mitad del presupuesto y nadie ha escrito.', `Se dejaría de gastar lo que queda: hasta ${moneyText(Math.max(0, c.budget - c.spent), c.currency)}.`);
      }
    }
  }

  private async suggest(campaign: string, rule: string, action: string, title: string, data: string[], reason: string, effect: string): Promise<void> {
    await this.db.query(
      `insert into ad_recommendations (campaign_id, rule, origin, action, title, data, reason, effect)
       select $1, $2, 'rule', $3, $4, $5, $6, $7 where not exists (select 1 from ad_recommendations where campaign_id = $1 and rule = $2)
       on conflict do nothing`,
      [campaign, rule, action, title, JSON.stringify(data), reason, effect],
    );
  }

  private async report(data: Partial<AdsConnection> & { outside?: unknown }): Promise<void> {
    await this.db.query(
      `insert into meta_cache (key, data) values ('ads', $1) on conflict (key) do update set data = meta_cache.data || $1, synced_at = now()`,
      [data],
    );
  }
}

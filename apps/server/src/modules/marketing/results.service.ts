import { Inject, Injectable } from '@nestjs/common';
import type { ResultRow, Results } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { CURRENT, CURRENT_NAME } from '../crm/shared.js';

/** Las fechas son días en la zona horaria de la cuenta publicitaria, como en el administrador de anuncios. */
@Injectable()
export class ResultsService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async read(from: string, to: string): Promise<Results> {
    const range = [from, to];
    const [info, ads, arrivals, sales] = await Promise.all([
      this.db.query<{ timeZone: string; currency: string | null; salesCurrency: string | null; syncedAt: Date | null; account: number | null; total: number }>(
        `select ad_time_zone() "timeZone", (select data ->> 'currency' from meta_cache where key = 'ads') currency, (select currency from business_profile) "salesCurrency",
                (select synced_at from meta_cache where key = 'ads') "syncedAt", (select sum(spend_minor)::bigint from ad_account_daily where day between $1 and $2) account,
                (select coalesce(sum(spend_minor), 0)::bigint from ad_insights_daily where day between $1 and $2) total`,
        range,
      ),
      this.db.query<{ ad: string; name: string | null; campaign: string | null; spend: number; impressions: number; clicks: number; chats: number }>(
        `select ad_external_id ad, max(ad_name) "name", max(campaign_name) campaign, sum(spend_minor)::bigint spend, sum(impressions)::bigint impressions, sum(clicks)::bigint clicks,
                sum(conversations)::bigint chats from ad_insights_daily where day between $1 and $2 group by 1`,
        range,
      ),
      this.db.query<{ ad: string; title: string | null; people: number }>(
        `select t.ad_external_id ad, max(t.ad_title) title, count(distinct coalesce(k.merged_into, k.id)) people from attribution_touches t join contacts k on k.id = t.contact_id
          where (t.occurred_at at time zone ad_time_zone())::date between $1 and $2 group by 1`,
        range,
      ),
      this.db.query<{ id: string; contactName: string; soldAt: Date; totalMinor: number; currency: string; ad: string | null; title: string | null; at: Date | null }>(
        `select s.id, ${CURRENT_NAME} "contactName", s.sold_at "soldAt", s.total_minor "totalMinor", s.currency, t.ad_external_id ad, t.ad_title title, t.occurred_at "at"
           from sales s ${CURRENT('s')} left join lateral ad_touch(s.contact_id, s.sold_at) t on true
          where s.cancelled_at is null and (s.sold_at at time zone ad_time_zone())::date between $1 and $2 order by s.sold_at desc`,
        range,
      ),
    ]);
    const { rows: names } = await this.db.query<{ ad: string; name: string; campaignId: string; campaign: string }>(
      `select a.external_id ad, k.name, c.id "campaignId", c.name campaign from ads a join creatives k on k.id = a.creative_id join ad_campaigns c on c.id = a.campaign_id where a.external_id is not null`,
    );
    const ours = new Map(names.map((n) => [n.ad, n]));
    const i = info.rows[0]!;
    const rows = new Map<string, ResultRow>();
    const row = (ad: string, name?: string | null, campaign?: string | null): ResultRow => {
      const own = ours.get(ad);
      const r = rows.get(ad) ?? {
        adId: ad, adName: own?.name ?? name ?? `Anuncio ${ad}`, campaignId: own?.campaignId ?? null, campaignName: own?.campaign ?? campaign ?? 'Creada fuera de Nexus',
        spendMinor: 0, impressions: 0, clicks: 0, metaConversations: 0, arrivals: 0, sales: 0, revenueMinor: 0,
      };
      rows.set(ad, r);
      return r;
    };
    for (const a of ads.rows) Object.assign(row(a.ad, a.name, a.campaign), { spendMinor: a.spend, impressions: a.impressions, clicks: a.clicks, metaConversations: a.chats });
    for (const a of arrivals.rows) row(a.ad, a.title).arrivals = a.people;
    const unattributed = { sales: 0, revenueMinor: 0 };
    for (const s of sales.rows) {
      const r = s.ad ? row(s.ad, s.title) : unattributed;
      r.sales++;
      // Una venta en otra moneda se cuenta, pero no se suma.
      if (s.currency === i.salesCurrency) r.revenueMinor += s.totalMinor;
    }
    const list = [...rows.values()].sort((a, b) => b.spendMinor - a.spendMinor || b.sales - a.sales);
    const sum = (k: 'arrivals' | 'sales' | 'revenueMinor') => list.reduce((n, r) => n + r[k], 0);
    return {
      from, to, timeZone: i.timeZone, currency: i.currency, salesCurrency: i.salesCurrency, rows: list,
      totals: { spendMinor: i.total, accountMinor: i.account, arrivals: sum('arrivals'), sales: sum('sales'), revenueMinor: sum('revenueMinor') },
      sales: sales.rows.map((s) => {
        const r = s.ad ? rows.get(s.ad)! : null;
        return {
          id: s.id, contactName: s.contactName, soldAt: s.soldAt.toISOString(), totalMinor: s.totalMinor, currency: s.currency,
          ad: r && { id: r.adId, name: r.adName, campaignName: r.campaignName, at: s.at!.toISOString() },
        };
      }),
      unattributed, syncedAt: i.syncedAt?.toISOString() ?? null,
    };
  }
}

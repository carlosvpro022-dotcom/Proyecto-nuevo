import { Inject, Injectable } from '@nestjs/common';
import type { Dashboard, Money, ResponseItem, Responses, User } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { AiService } from '../ai/ai.service.js';
import { ProposalsService } from '../approvals/proposals.service.js';
import { viewerParams, VISIBLE } from '../conversations/access.js';
import { OWN } from '../crm/opportunities.service.js';
import { TasksService } from '../crm/tasks.service.js';
import { ResultsService } from '../marketing/results.service.js';

const MAX_ITEMS = 500;

/**
 * Cada vez que un cliente escribe y cuánto tarda en contestarle el equipo.
 * Varios mensajes seguidos cuentan como uno, desde el primero. Un envío a
 * varios no es una respuesta, y lo que no llegó a salir, tampoco. Usa $1 y $2.
 */
const TURNS = `
  said as (
    select m.conversation_id, m.sent_at, m.seq, m.direction, m.proposal_id, m.is_external, c.channel, c.is_archived, k.is_blocked,
           coalesce(k.name, k.profile_name, (select '+' || value from contact_identities where contact_id = k.id and kind = 'phone' and is_current limit 1), 'Sin nombre') contact
      from messages m join conversations c on c.id = m.conversation_id
      join contacts k on k.id = c.contact_id and k.merged_into is null and k.erased_at is null
      left join action_proposals p on p.id = m.proposal_id
     where ${VISIBLE} and m.type not in ('system', 'reaction')
       and (m.direction = 'in' or (m.status in ('sent', 'delivered', 'read') and p.parent_id is null))),
  ordered as (
    select said.*, lag(direction) over w previous,
           min(sent_at) filter (where direction = 'out') over (partition by conversation_id order by sent_at, seq rows between 1 following and unbounded following) answered_at
      from said window w as (partition by conversation_id order by sent_at, seq)),
  turns as (select * from ordered where direction = 'in' and previous is distinct from 'in'),
  waiting as (select * from turns where answered_at is null and not is_archived and not is_blocked),
  answered as (select * from turns where answered_at is not null and (sent_at at time zone ad_time_zone())::date between $3 and $4)`;
const SECONDS = 'extract(epoch from coalesce(answered_at, now()) - sent_at)';

/** Solo lee, y toma cada cifra de donde la toma su página de detalle. */
@Injectable()
export class DashboardService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(ProposalsService) private readonly proposals: ProposalsService,
    @Inject(TasksService) private readonly tasks: TasksService,
    @Inject(ResultsService) private readonly results: ResultsService,
    @Inject(AiService) private readonly ai: AiService,
  ) {}

  async read(viewer: User, from: string, to: string): Promise<Dashboard> {
    const who = viewerParams(viewer);
    const staff = viewer.role !== 'asesor';
    const [pending, overdue, chats, funnel, sales, results, ai] = await Promise.all([
      this.proposals.pending(viewer),
      this.tasks.list(viewer, { show: 'alerts', everyone: false }),
      this.db.query<{ timeZone: string; unread: number; waiting: number; since: Date | null; answered: number; median: number | null; slow: number | null }>(
        `with ${TURNS}
         select ad_time_zone() "timeZone",
                (select count(*) from conversations c join contacts k on k.id = c.contact_id and k.merged_into is null and k.erased_at is null
                  where ${VISIBLE} and c.unread_count > 0 and not c.is_archived) unread,
                (select count(*) from waiting) waiting, (select min(sent_at) from waiting) since,
                count(*) answered, percentile_cont(0.5) within group (order by ${SECONDS}) median, percentile_cont(0.9) within group (order by ${SECONDS}) slow
           from answered`,
        [...who, from, to],
      ),
      this.db.query<Dashboard['funnel'][number]>(
        `with o as (select o.stage_id, o.currency, o.value_minor from opportunities o join contacts k0 on k0.id = o.contact_id join contacts k on k.id = coalesce(k0.merged_into, k0.id)
                     where ${OWN} and o.state = 'open' and k.erased_at is null)
         select g.id, g.name, (select count(*) from o where o.stage_id = g.id) count,
                (select coalesce(jsonb_agg(t order by t.currency), '[]') from (select currency, sum(value_minor)::bigint minor from o where o.stage_id = g.id and value_minor is not null group by 1) t) totals
           from pipeline_stages g where g.is_active order by g.position`,
        who,
      ),
      this.db.query<Money & { n: number }>(
        `select s.currency, sum(s.total_minor)::bigint minor, count(*) n from sales s
          where ($1::boolean or s.seller_id = $2::uuid) and s.cancelled_at is null and (s.sold_at at time zone ad_time_zone())::date between $3 and $4 group by 1 order by 1`,
        [...who, from, to],
      ),
      staff ? this.results.read(from, to) : null,
      staff ? this.ai.settings() : null,
    ]);
    const c = chats.rows[0]!;
    return {
      from, to, timeZone: c.timeZone,
      pending: { ...pending, unread: c.unread, waiting: c.waiting, waitingSince: c.since?.toISOString() ?? null, overdueTasks: overdue.length },
      responses: { answered: c.answered, medianSeconds: c.median, slowSeconds: c.slow },
      funnel: funnel.rows,
      sales: { count: sales.rows.reduce((n, r) => n + r.n, 0), totals: sales.rows.map(({ currency, minor }) => ({ currency, minor })) },
      ads: results && {
        connected: results.currency !== null, currency: results.currency, spendMinor: results.totals.spendMinor, salesCurrency: results.salesCurrency,
        sales: results.totals.sales, revenueMinor: results.totals.revenueMinor,
        ratio: results.totals.spendMinor > 0 && results.currency === results.salesCurrency ? results.totals.revenueMinor / results.totals.spendMinor : null,
      },
      ai: ai && { spentMicros: ai.spentMicros, monthlyCapUsd: ai.monthlyCapUsd },
    };
  }

  async responses(viewer: User, from: string, to: string): Promise<Responses> {
    const item = `jsonb_build_object('conversationId', t.conversation_id, 'contactName', t.contact, 'channel', t.channel, 'receivedAt', t.sent_at, 'answeredAt', t.answered_at,
      'seconds', ${SECONDS}, 'byName', (select coalesce(u.name, case when m.is_external then 'Desde Facebook' end) from messages m
         left join approvals a on a.proposal_id = m.proposal_id left join users u on u.id = a.approved_by
        where m.conversation_id = t.conversation_id and m.direction = 'out' and m.sent_at = t.answered_at order by m.seq limit 1))`;
    const { rows } = await this.db.query<Responses>(
      `with ${TURNS}
       select ad_time_zone() "timeZone",
              (select coalesce(jsonb_agg(${item} order by t.sent_at), '[]') from (select * from waiting order by sent_at limit ${MAX_ITEMS}) t) waiting,
              (select coalesce(jsonb_agg(${item} order by ${SECONDS} desc), '[]') from (select * from answered order by ${SECONDS} desc limit ${MAX_ITEMS}) t) answered`,
      [...viewerParams(viewer), from, to],
    );
    const iso = (i: ResponseItem) => ({ ...i, receivedAt: new Date(i.receivedAt).toISOString(), answeredAt: i.answeredAt && new Date(i.answeredAt).toISOString() });
    const r = rows[0]!;
    return { timeZone: r.timeZone, waiting: r.waiting.map(iso), answered: r.answered.map(iso) };
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { digitsOf, moneyText, SOURCES, type AdTexts, type MarketingAiInput, type MarketingSource, type Research, type Source, type Strategy } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService } from '../audit/audit.service.js';
import { ClaudeClient, type Answer, type Spent, type WebSource } from './claude.client.js';
import { check, type Source as Text } from './figures.js';
import { minimize } from './minimize.js';
import { blocksOf, marketingSystem, OUTPUTS, promptOf, WEB_SEARCH, type Item } from './prompts.js';
import { chargeRun, closeRun, readKnowledge, startRun, type Knowledge } from './runs.js';

const DAYS = 180;
interface Setup {
  model: string;
  business: string;
  country: string | null;
  now: string;
  cap: number | null;
}
interface CampaignFacts {
  ref: string;
  id: string;
  currency: string;
  budget: number;
  spent: number;
  text: string;
}

/**
 * Investiga, redacta anuncios y recomienda cambios. Solo lee cifras agregadas
 * del negocio: ni mensajes ni datos de personas. Lo que deja son textos que
 * alguien tiene que revisar; no prepara ni una sola operación.
 */
@Injectable()
export class MarketingAssistant {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ClaudeClient) private readonly claude: ClaudeClient,
  ) {}

  async run(id: string, input: MarketingAiInput): Promise<void> {
    const setup = (
      await this.db.query<Setup>(
        `select s.model, coalesce(b.name, 'el negocio') business, b.country, to_char(now() at time zone coalesce(b.time_zone, 'UTC'), 'YYYY-MM-DD') now,
                (select campaign_minor from spend_limits where scope = 'anuncios') cap from ai_settings s, business_profile b`,
      )
    ).rows[0]!;
    if (input.task === 'investigar') return this.research(id, setup, input);
    if (input.task === 'redactar') return this.write(id, setup, input.strategyId);
    return this.recommend(id, setup);
  }

  private async research(id: string, s: Setup, { goal, web }: Extract<MarketingAiInput, { task: 'investigar' }>): Promise<void> {
    const [facts, knowledge] = [await this.facts(), await readKnowledge(this.db)];
    const system = marketingSystem('investigar', s.business);
    const base = { objetivo: goal, datos: facts.map(({ ref, title, body }) => ({ ref, titulo: title, texto: body })), conocimiento: knowledge.map(({ ref, title, body }) => ({ ref, titulo: title, texto: body })) };
    const ask = (extra: object) => ({ model: s.model, system, user: blocksOf(s.now, { ...base, ...extra }), output: OUTPUTS.investigar });
    // Lo que traiga la web no pasa de 20 fragmentos recortados.
    const ceiling = this.claude.ceiling(ask(web ? { web: 'x'.repeat(80_000) } : {})) + (web ? this.claude.searchCeiling(s.model) : 0);
    if (await this.cannotStart(id, 'investigar', s.model, ceiling)) return;

    let pages: WebSource[] = [];
    let searched: Spent | 'unknown' | null = null;
    const warnings: string[] = [];
    if (web) {
      const found = await this.claude.search(s.model, WEB_SEARCH, `Fecha: ${s.now}. País: ${s.country ?? 'sin indicar'}.\n\nObjetivo: ${goal}`);
      searched = found.spent;
      if (found.ok) pages = found.value;
      if (!pages.length) warnings.push('La búsqueda en la web no dio resultados que se puedan citar');
    }
    const sites = pages.map((p, i) => ({ ...p, ref: `W${i + 1}` }));
    const answer = await this.claude.ask(ask(web ? { web: sites.map(({ ref, title, text }) => ({ ref, titulo: title, texto: text })) } : {}));
    await this.finish(id, answer, searched, async (_q, v) => {
      const texts = new Map<string, Text & { source: MarketingSource }>([
        ...facts.map((f) => [f.ref, { id: f.ref, title: f.title, text: f.body, source: { kind: 'datos', title: f.title, text: f.body } }] as const),
        ...knowledge.map((k) => [k.ref, { id: k.ref, title: k.title, text: k.body, source: { kind: 'conocimiento', title: k.title, text: k.body } }] as const),
        ...sites.map((w) => [w.ref, { id: w.ref, title: w.title, text: w.text, source: { kind: 'web', title: w.title, url: w.url } }] as const),
      ]);
      // Un hallazgo sin fuente, o con una cifra que su fuente no dice, no se enseña.
      const findings = v.hallazgos.filter((h) => {
        const from = texts.get(h.fuente);
        if (!from) return false;
        return !check(h.texto, [from], '').blocked.length;
      });
      const dropped = v.hallazgos.length - findings.length;
      if (dropped) warnings.push(dropped === 1 ? 'Se descartó un hallazgo porque su fuente no lo respaldaba' : `Se descartaron ${dropped} hallazgos porque su fuente no los respaldaba`);
      const e = v.estrategia;
      const plan = { goal: e.objetivo, audience: e.publico, message: e.mensaje, offer: e.oferta, budget: e.presupuesto, metric: e.metrica };
      const loose = check(Object.values(plan).join('\n'), [...texts.values()], goal);
      warnings.push(...loose.blocked.map((b) => `«${b}» no consta en ninguna fuente: compruébalo antes de usarlo`), ...loose.warnings);
      const cited = [...new Set(findings.map((f) => f.fuente))];
      const result: Research = {
        findings: findings.map((f) => ({ text: f.texto, source: String(cited.indexOf(f.fuente) + 1) })),
        strategy: { name: e.nombre.slice(0, 120), ...plan }, missing: v.datos_que_faltan.slice(0, 10), warnings,
      };
      return { result, sources: cited.map((ref) => texts.get(ref)!.source) };
    });
  }

  private async write(id: string, s: Setup, strategyId: string): Promise<void> {
    const strategy = (await this.db.query<Pick<Strategy, 'name' | 'body'>>('select name, body from strategies where id = $1', [strategyId])).rows[0];
    if (!strategy) return closeRun(this.db, id, 'skipped', 'cambio');
    const knowledge = await readKnowledge(this.db);
    const ask = {
      model: s.model, system: marketingSystem('redactar', s.business), output: OUTPUTS.redactar,
      user: blocksOf(s.now, { estrategia: { nombre: strategy.name, ...strategy.body }, conocimiento: knowledge.map(({ ref, title, body }) => ({ ref, titulo: title, texto: body })) }),
    };
    if (await this.cannotStart(id, 'redactar', s.model, this.claude.ceiling(ask))) return;
    await this.finish(id, await this.claude.ask(ask), null, async (_q, v) => {
      const used = new Map<string, Knowledge>();
      const options = v.versiones.slice(0, 5).map((o) => {
        const { blocked, warnings, found } = check(`${o.titulo}\n${o.texto}\n${o.descripcion}`, knowledge.map((k) => ({ id: k.id, title: k.title, text: k.body })), '');
        for (const k of knowledge) if (found.has(k.id)) used.set(k.id, k);
        if (o.titulo.length > 40 || o.texto.length > 500 || o.descripcion.length > 60) warnings.push('Es más largo de lo que admite el anuncio: habrá que recortarlo');
        return { headline: o.titulo.trim(), body: o.texto.trim(), description: o.descripcion.trim(), blocked, warnings };
      });
      return { result: { options } satisfies AdTexts, sources: [...used.values()].map((k) => ({ kind: 'conocimiento' as const, title: k.title, text: k.body })) };
    });
  }

  private async recommend(id: string, s: Setup): Promise<void> {
    const campaigns = await this.campaigns();
    if (!campaigns.some((c) => c.spent > 0)) return closeRun(this.db, id, 'skipped', 'sin_datos');
    const ask = {
      model: s.model, system: marketingSystem('recomendar', s.business), output: OUTPUTS.recomendar,
      user: blocksOf(s.now, { campanas: campaigns.map((c) => ({ ref: c.ref, resultados: c.text })) }),
    };
    if (await this.cannotStart(id, 'recomendar', s.model, this.claude.ceiling(ask))) return;
    await this.finish(id, await this.claude.ask(ask), null, async (q, v) => {
      await q.query(`update ad_recommendations set state = 'dismissed' where origin = 'ai' and state = 'open'`);
      let count = 0;
      for (const r of v.recomendaciones.slice(0, 10)) {
        const c = campaigns.find((x) => x.ref === r.campana);
        if (!c || !r.datos.length || !r.motivo.trim() || !r.efecto.trim()) continue;
        const budget = r.accion === 'presupuesto' && r.presupuesto ? Math.round(r.presupuesto * 10 ** digitsOf(c.currency)) : null;
        // No se recomienda lo que no se podría hacer, ni con cifras que no salgan de los resultados.
        if (r.accion === 'presupuesto' && (!budget || budget === c.budget || budget < c.spent * 1.1 || (s.cap && budget > s.cap))) continue;
        const allowed = [{ id: c.id, title: '', text: `${c.text}\n${budget ? moneyText(budget, c.currency) : ''}` }];
        if (check([r.titulo, ...r.datos, r.motivo, r.efecto].join('\n'), allowed, '').blocked.length) continue;
        await q.query(
          `insert into ad_recommendations (campaign_id, origin, ai_run_id, action, budget_minor, title, data, reason, effect) values ($1, 'ai', $2, $3, $4, $5, $6, $7, $8)`,
          [c.id, id, r.accion, budget, r.titulo.slice(0, 200), JSON.stringify(r.datos.slice(0, 8)), r.motivo, r.efecto],
        );
        count++;
      }
      return { result: { count }, sources: campaigns.map((c) => ({ kind: 'datos' as const, title: 'Resultados de la campaña', text: c.text })) };
    });
  }

  private async cannotStart(id: string, task: MarketingAiInput['task'], model: string, ceiling: number): Promise<boolean> {
    const why = await this.db.tx((q) => startRun(q, id, task, model, null, ceiling, promptOf(task)));
    if (why) await closeRun(this.db, id, 'skipped', why);
    return Boolean(why);
  }

  private async finish<T>(
    id: string, answer: Answer<T>, before: Spent | 'unknown' | null, build: (q: Queryable, value: T) => Promise<{ result: object; sources: MarketingSource[] }>,
  ): Promise<void> {
    await this.db.tx(async (q) => {
      // Si de alguna parte no se sabe el coste, sigue contando la reserva entera.
      if (answer.spent !== 'unknown' && before !== 'unknown') await chargeRun(q, id, add(answer.spent, before));
      if (!answer.ok) return closeRun(q, id, 'failed', answer.reason);
      const { result, sources } = await build(q, answer.value);
      await q.query(`update ai_runs set state = 'done', finished_at = now(), result = $2, sources = $3 where id = $1`, [id, JSON.stringify(result), JSON.stringify(sources)]);
      await this.audit.record(q, 'system', 'ia.marketing', { entity: 'ai_run', id });
    });
  }

  /** Cifras del negocio, sumadas. Ninguna permite saber de quién son. */
  private async facts(): Promise<Item[]> {
    const since = `now() - interval '${DAYS} days'`;
    const [sales, products, funnel, topics, campaigns] = [
      await this.db.query<{ source: Source; currency: string; n: number; total: number }>(
        `select source, currency, count(*) n, sum(total_minor)::bigint total from sales where cancelled_at is null and sold_at > ${since} group by 1, 2 order by total desc`),
      await this.db.query<{ name: string; n: number }>(
        `select i.name, sum(i.quantity)::bigint n from sale_items i join sales s on s.id = i.sale_id where s.cancelled_at is null and s.sold_at > ${since} group by 1 order by 2 desc limit 10`),
      await this.db.query<{ source: Source; open: number; won: number; lost: number }>(
        `select source, count(*) filter (where state = 'open') open, count(*) filter (where state = 'won') won, count(*) filter (where state = 'lost') lost
           from opportunities where created_at > ${since} group by 1 order by count(*) desc`),
      await this.db.query<{ intent: string; n: number }>(
        `select result ->> 'intent' intent, count(distinct conversation_id) n from ai_runs where task = 'analizar' and state = 'done' and result ? 'intent' and created_at > ${since} group by 1 order by 2 desc`),
      await this.campaigns(),
    ];
    const list = (title: string, lines: string[], empty: string): Omit<Item, 'ref'> => ({ kind: 'datos', title, body: lines.join('\n') || empty });
    return [
      list(`Ventas de los últimos ${DAYS} días, por origen`, sales.rows.map((r) => `${SOURCES[r.source]}: ${r.n} ventas, ${moneyText(r.total, r.currency)}`), 'No hay ventas registradas.'),
      list(`Lo más vendido en ${DAYS} días`, products.rows.map((r) => `${minimize(r.name)}: ${r.n} unidades`), 'No hay ventas registradas.'),
      list(`Oportunidades de los últimos ${DAYS} días, por origen`, funnel.rows.map((r) => `${SOURCES[r.source]}: ${r.open} abiertas, ${r.won} ganadas, ${r.lost} perdidas`), 'No hay oportunidades registradas.'),
      list('De qué tratan las conversaciones analizadas', topics.rows.map((r) => `${r.intent}: ${r.n} conversaciones`), 'Aún no hay conversaciones analizadas.'),
      list('Resultados de las campañas', campaigns.map((c) => c.text), 'Aún no hay campañas con resultados.'),
    ].map((i, n) => ({ ...i, ref: `D${n + 1}` }));
  }

  private async campaigns(): Promise<CampaignFacts[]> {
    const { rows } = await this.db.query<{
      id: string; name: string; state: string; budget: number; currency: string; days: number; left: number; spent: number; impressions: number; clicks: number; arrivals: number; sales: number; revenue: number; sale_currency: string | null;
    }>(
      `select c.id, c.name, c.state, c.budget_minor budget, c.currency, i.days, greatest(0, ceil(extract(epoch from c.ends_at - now()) / 86400))::int "left", i.spent, i.impressions, i.clicks,
              (select count(distinct t.contact_id) from attribution_touches t join ads a on a.external_id = t.ad_external_id where a.campaign_id = c.id) arrivals, v.n sales, v.total revenue, b.currency sale_currency
         from ad_campaigns c cross join business_profile b
         cross join lateral (select count(distinct day) days, coalesce(sum(spend_minor), 0)::bigint spent, coalesce(sum(impressions), 0)::bigint impressions, coalesce(sum(clicks), 0)::bigint clicks
                               from ad_insights_daily where campaign_external_id = c.external_id) i
         cross join lateral (select count(*) n, coalesce(sum(s.total_minor) filter (where s.currency = b.currency), 0)::bigint total from sales s cross join lateral ad_touch(s.contact_id, s.sold_at) t
                              join ads a on a.external_id = t.ad_external_id where a.campaign_id = c.id and s.cancelled_at is null) v
        where c.state in ('active', 'paused') order by c.created_at desc limit 20`,
    );
    return rows.map((r, i) => ({
      ref: `A${i + 1}`, id: r.id, currency: r.currency, budget: r.budget, spent: r.spent,
      text: [
        `Campaña «${minimize(r.name)}» (${r.state === 'active' ? 'activa' : 'en pausa'})`, `presupuesto total ${moneyText(r.budget, r.currency)}`, `gastado ${moneyText(r.spent, r.currency)}`,
        `${r.days} días con datos`, `${r.left} días por delante`, `${r.impressions} impresiones`, `${r.clicks} clics`, `${r.arrivals} personas escribieron desde el anuncio`,
        `${r.sales} ventas atribuidas${r.sale_currency ? ` por ${moneyText(r.revenue, r.sale_currency)}` : ''}`, ...(r.arrivals ? [`${moneyText(Math.round(r.spent / r.arrivals), r.currency)} por persona que escribió`] : []),
      ].join('; '),
    }));
  }
}

const add = (a: Spent, b: Spent | null): Spent =>
  b ? { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cachedTokens: a.cachedTokens + b.cachedTokens, micros: a.micros + b.micros } : a;

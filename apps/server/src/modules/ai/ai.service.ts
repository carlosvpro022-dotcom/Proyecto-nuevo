import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  AI_REASONS, KNOWLEDGE_MAX_CHARS, transcriptText, type AiCase, type AiCaseInput, type AiConversation, type AiReason, type AiRun, type AiSettings, type AiSettingsInput,
  type ConversationTask, type KnowledgeInput, type KnowledgeItem, type MarketingAi, type MarketingAiInput, type User, type Verdict,
} from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { obstacleTo } from '../approvals/obstacles.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { viewerParams, VISIBLE } from '../conversations/access.js';
import { QUEUES } from '../jobs/queues.js';
import { enqueueAi } from './enqueue.js';
import { anonymize } from './minimize.js';

const ITEM = `k.id, k.kind, k.title, k.body, k.is_active "isActive", k.updated_at "updatedAt",
  (select name from users where id = k.updated_by) "updatedByName"`;
const MONTH = `(select date_trunc('month', now() at time zone coalesce(time_zone, 'UTC')) at time zone coalesce(time_zone, 'UTC') from business_profile)`;

/** Lo que ven y deciden las personas. Pedir algo a la IA solo lo apunta: lo hace el worker. */
@Injectable()
export class AiService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  // ─── Ajustes ───

  async settings(q: Queryable = this.db): Promise<AiSettings> {
    const { rows } = await q.query<AiSettings>(
      `select s.enabled, s.model, s.auto_draft "autoDraft", s.auto_analysis "autoAnalysis", s.is_connected connected,
              l.monthly_minor / 100 "monthlyCapUsd", ai_spent() "spentMicros", ai_unavailable() unavailable,
              (select jsonb_build_object('runs', count(*) filter (where started_at is not null), 'failed', count(*) filter (where r.state = 'failed'),
                        'drafts', count(r.proposal_id), 'approved', count(*) filter (where exists (select 1 from approvals a where a.proposal_id = r.proposal_id)))
                 from ai_runs r where r.created_at >= ${MONTH}) "month"
         from ai_settings s, spend_limits l where l.scope = 'ia'`,
    );
    return rows[0]!;
  }

  async updateSettings(actor: Actor, v: AiSettingsInput): Promise<AiSettings> {
    return this.db.tx(async (q) => {
      await q.query('update spend_limits set monthly_minor = $1, changed_by = $2, changed_at = now() where scope = $3', [
        v.monthlyCapUsd === null ? null : v.monthlyCapUsd * 100, actor.id, 'ia',
      ]);
      await q.query('update ai_settings set enabled = $1, model = $2, auto_draft = $3, auto_analysis = $4, updated_at = now()', [v.enabled, v.model, v.autoDraft, v.autoAnalysis]);
      await this.audit.record(q, actor, 'ia.ajustada', null, { ...v });
      return this.settings(q);
    });
  }

  async runs(): Promise<AiRun[]> {
    const { rows } = await this.db.query<AiRun>(
      `select r.id, r.task, r.state, r.reason, u.name "requestedByName", r.conversation_id "conversationId",
              r.conversation_id is null and r.input is null "isCase", r.model, p.hash "promptVersion", r.input_tokens "inputTokens", r.output_tokens "outputTokens",
              r.cost_micros "costMicros", r.cost_is_estimate "costIsEstimate", r.created_at at
         from ai_runs r left join users u on u.id = r.requested_by left join prompt_versions p on p.id = r.prompt_version_id
        order by r.created_at desc limit 100`,
    );
    return rows;
  }

  // ─── Conocimiento ───

  async knowledge(): Promise<KnowledgeItem[]> {
    return (await this.db.query<KnowledgeItem>(`select ${ITEM} from knowledge_items k order by k.kind, k.created_at`)).rows;
  }

  async saveKnowledge(actor: Actor, id: string | null, v: KnowledgeInput): Promise<KnowledgeItem> {
    return this.db.tx(async (q) => {
      const values = [v.kind, v.title, v.body, v.isActive, actor.id];
      const { rows } = id
        ? await q.query<{ id: string }>('update knowledge_items set kind = $1, title = $2, body = $3, is_active = $4, updated_by = $5, updated_at = now() where id = $6 returning id', [...values, id])
        : await q.query<{ id: string }>('insert into knowledge_items (kind, title, body, is_active, updated_by) values ($1, $2, $3, $4, $5) returning id', values);
      if (!rows[0]) throw new NotFoundException('Eso ya no existe');
      const { rows: size } = await q.query<{ chars: number }>('select coalesce(sum(length(title) + length(body)), 0)::int chars from knowledge_items where is_active');
      if (size[0]!.chars > KNOWLEDGE_MAX_CHARS) throw new ConflictException('Es demasiado texto en total. Resume, o desactiva algo que ya no haga falta');
      await this.audit.record(q, actor, id ? 'conocimiento.modificado' : 'conocimiento.creado', { entity: 'knowledge', id: rows[0].id }, { title: v.title, active: v.isActive });
      return (await q.query<KnowledgeItem>(`select ${ITEM} from knowledge_items k where k.id = $1`, [rows[0].id])).rows[0]!;
    });
  }

  async removeKnowledge(actor: Actor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      const { rows } = await q.query<{ title: string }>('delete from knowledge_items where id = $1 returning title', [id]);
      if (!rows[0]) throw new NotFoundException('Eso ya no existe');
      await this.audit.record(q, actor, 'conocimiento.borrado', { entity: 'knowledge', id }, { title: rows[0].title });
      return { ok: true };
    });
  }

  // ─── En una conversación ───

  async conversation(viewer: User, id: string): Promise<AiConversation> {
    await this.visible(this.db, viewer, id);
    const { rows } = await this.db.query<AiConversation>(
      `select ai_unavailable() unavailable,
              (select coalesce(jsonb_agg(distinct task), '[]') from ai_runs where conversation_id = $1 and state in ('queued', 'running')) working,
              (select r.result || jsonb_build_object('at', r.finished_at, 'messages', (r.sources -> 0 ->> 'count')::int, 'outdated', exists (
                        select 1 from messages m where m.conversation_id = $1 and m.seq > r.seen_seq and m.type not in ('system', 'reaction')))
                 from ai_runs r where r.conversation_id = $1 and r.task = 'analizar' and r.state = 'done' and r.result is not null order by r.created_at desc limit 1) analysis,
              (select jsonb_build_object('at', r.finished_at, 'reason', r.reason, 'blocked', coalesce(r.result -> 'blocked', '[]'), 'missing', coalesce(r.result -> 'missing', '[]'))
                 from (select * from ai_runs where conversation_id = $1 and task = 'responder' order by created_at desc limit 1) r
                where r.finished_at is not null and r.proposal_id is null and (r.requested_by is not null or r.state = 'done')
                  and not exists (select 1 from messages m where m.conversation_id = $1 and m.sent_at > r.finished_at)) "noDraft"`,
      [id],
    );
    return rows[0]!;
  }

  async request(actor: Actor & { user: User }, id: string, task: ConversationTask): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      await this.visible(q, actor.user, id);
      await this.assertAvailable(q);
      if ((await q.query(`select 1 from ai_runs where conversation_id = $1 and task = $2 and state = 'running'`, [id, task])).rowCount) {
        throw new ConflictException('Ya lo está haciendo');
      }
      if (task === 'responder') {
        const obstacle = await obstacleTo(q, id, { type: 'text' }, 'ai');
        if (obstacle) throw new ConflictException(obstacle);
      }
      return { id: await enqueueAi(q, { conversationId: id }, task, actor.id) };
    });
  }

  // ─── En marketing ───

  async marketing(): Promise<MarketingAi> {
    const { rows } = await this.db.query<MarketingAi>(
      `select ai_unavailable() unavailable, coalesce((select jsonb_agg(x) from (
                select distinct on (task) id, task, state, reason, input, result, sources, created_at at from ai_runs where input is not null order by task, created_at desc) x), '[]') runs`,
    );
    return rows[0]!;
  }

  async requestMarketing(actor: Actor, v: MarketingAiInput): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      await q.query(`select pg_advisory_xact_lock(hashtext('nexus:ia:marketing'))`);
      await this.assertAvailable(q);
      if ((await q.query(`select 1 from ai_runs where task = $1 and input is not null and state in ('queued', 'running')`, [v.task])).rowCount) throw new ConflictException('Ya lo está haciendo');
      if (v.task === 'redactar' && !(await q.query('select 1 from strategies where id = $1', [v.strategyId])).rowCount) throw new NotFoundException('Esa estrategia ya no existe');
      const { rows } = await q.query<{ id: string }>('insert into ai_runs (task, input, requested_by) values ($1, $2, $3) returning id', [v.task, v, actor.id]);
      await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.ai, rows[0]!.id]);
      return rows[0]!;
    });
  }

  // ─── Evaluación ───

  async cases(): Promise<AiCase[]> {
    const { rows } = await this.db.query<AiCase>(
      `select c.id, c.title, c.messages,
              case when r.id is null then null else jsonb_build_object('id', r.id, 'state', r.state, 'reason', r.reason, 'draft', r.result, 'sources', r.sources,
                'verdict', r.verdict, 'invents', r.invents) end run
         from ai_cases c left join lateral (select * from ai_runs where case_id = c.id order by created_at desc limit 1) r on true
        order by c.created_at, c.id`,
    );
    return rows;
  }

  /** La conversación sin los datos que identifican a la persona, para revisarla antes de guardarla. */
  async transcript(viewer: User, id: string): Promise<{ title: string; text: string }> {
    await this.visible(this.db, viewer, id);
    const { rows } = await this.db.query<{ direction: 'in' | 'out'; body: string; names: Array<string | null> }>(
      `select m.direction, m.body, array[k.name, k.profile_name] names
         from messages m join conversations c on c.id = m.conversation_id join contacts k on k.id = c.contact_id
        where m.conversation_id = $1 and m.body <> '' and m.type not in ('system', 'reaction') and (m.direction = 'in' or m.status not in ('failed', 'cancelled'))
        order by m.sent_at desc, m.seq desc limit 30`,
      [id],
    );
    // Hasta lo último que dijo el cliente: es a lo que hay que contestar.
    const turns = rows.slice(Math.max(0, rows.findIndex((m) => m.direction === 'in'))).reverse();
    return {
      title: 'Conversación anonimizada',
      text: transcriptText(turns.map((m) => ({ from: m.direction === 'in' ? 'cliente' : 'negocio', text: anonymize(m.body, m.names).slice(0, 2000) }))),
    };
  }

  async addCase(actor: Actor & { user: User }, v: AiCaseInput): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      if (v.conversationId) await this.visible(q, actor.user, v.conversationId);
      const { rows } = await q.query<{ id: string }>('insert into ai_cases (title, messages, conversation_id, created_by) values ($1, $2, $3, $4) returning id', [
        v.title, JSON.stringify(v.messages), v.conversationId ?? null, actor.id,
      ]);
      await this.audit.record(q, actor, 'evaluacion.caso', { entity: 'ai_case', id: rows[0]!.id });
      return rows[0]!;
    });
  }

  async removeCase(actor: Actor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      await q.query(
        `update ai_runs set result = null, sources = '[]', state = case when state = 'queued' then 'skipped' else state end,
                reason = case when state = 'queued' then 'cambio' else reason end where case_id = $1`,
        [id],
      );
      if (!(await q.query('delete from ai_cases where id = $1', [id])).rowCount) throw new NotFoundException('Ese caso ya no existe');
      await this.audit.record(q, actor, 'evaluacion.caso_borrado', { entity: 'ai_case', id });
      return { ok: true };
    });
  }

  /** Pide el borrador de un caso, o de todos los que aún no lo tienen. */
  async runCases(actor: Actor, id?: string): Promise<{ count: number }> {
    return this.db.tx(async (q) => {
      await this.assertAvailable(q);
      const { rows } = await q.query<{ id: string }>(
        `select c.id from ai_cases c where ($1::uuid is null or c.id = $1)
            and not exists (select 1 from ai_runs r where r.case_id = c.id and (r.state in ('queued', 'running') or ($1 is null and r.state = 'done')))
          order by c.created_at for update of c`,
        [id ?? null],
      );
      for (const c of rows) await enqueueAi(q, { caseId: c.id }, 'responder', actor.id);
      await this.audit.record(q, actor, 'evaluacion.ejecutada', null, { count: rows.length });
      return { count: rows.length };
    });
  }

  async judge(actor: Actor, id: string, v: { runId: string; verdict: Verdict; invents: boolean }): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      const { rowCount } = await q.query(
        `update ai_runs set verdict = $3, invents = $4, judged_by = $5 where id = $1 and case_id = $2 and state = 'done'
            and id = (select id from ai_runs where case_id = $2 order by created_at desc limit 1)`,
        [v.runId, id, v.verdict, v.invents, actor.id],
      );
      if (!rowCount) throw new ConflictException('Ese borrador ya no es el último. Recarga y revisa');
      await this.audit.record(q, actor, 'evaluacion.juzgada', { entity: 'ai_case', id }, { verdict: v.verdict, invents: v.invents });
      return { ok: true };
    });
  }

  private async visible(q: Queryable, viewer: User, id: string): Promise<void> {
    const { rowCount } = await q.query(
      `select 1 from conversations c join contacts k on k.id = c.contact_id and k.erased_at is null where ${VISIBLE} and c.id = $3`,
      [...viewerParams(viewer), id],
    );
    if (!rowCount) throw new NotFoundException('Conversación no encontrada o asignada a otra persona');
  }

  private async assertAvailable(q: Queryable): Promise<void> {
    const why = (await q.query<{ why: AiReason | null }>('select ai_unavailable() why')).rows[0]!.why;
    if (why) throw new ConflictException({ message: AI_REASONS[why], code: 'ai' });
  }
}

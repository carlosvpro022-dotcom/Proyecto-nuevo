import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { KNOWLEDGE_KINDS, MESSENGER_MAX_TEXT, type AiAnalysis, type AiDraft, type AiReason, type AiSource, type AiTask, type Channel, type KnowledgeKind } from '@nexus/contracts';
import type { z } from 'zod';
import { Db, type Queryable } from '../../common/db.js';
import { obstacleTo } from '../approvals/obstacles.js';
import { AuditService } from '../audit/audit.service.js';
import { addressOf, type MessagePayload } from '../conversations/outgoing.js';
import { ClaudeClient, type Answer, type Spent } from './claude.client.js';
import { withdrawAiDrafts } from './enqueue.js';
import { check } from './figures.js';
import { minimize } from './minimize.js';
import { OUTPUTS, promptOf, systemOf, userOf, type Item, type Turn } from './prompts.js';

const MAX_MESSAGES = 30;
const MAX_CHARS = 12_000;
const MAX_PER_MESSAGE = 2_000;
const WHATSAPP_MAX_TEXT = 4_096;
/** Pasado este tiempo, quien la llevaba ya no va a terminarla. */
const LOST_MINUTES = 5;

const PLACEHOLDERS: Record<string, string> = { image: 'imagen', video: 'vídeo', audio: 'audio', document: 'documento', sticker: 'sticker', location: 'ubicación', contacts: 'contacto', template: 'plantilla' };

interface Run {
  id: string;
  task: AiTask;
  state: string;
  auto: boolean;
  lost: boolean;
  conversationId: string | null;
  caseId: string | null;
}
interface Context {
  turns: Turn[];
  seq: number;
  /** Quién escribió lo último. */
  last: Turn['de'] | undefined;
}
interface Knowledge extends Item {
  id: string;
}
type Result = { value: AiAnalysis | AiDraft; sources: AiSource[] };

/** Ejecuta una tarea de la IA. Un fallo queda anotado y no se propaga: nadie depende de que esto funcione para atender. */
@Injectable()
export class AiRunner implements OnApplicationBootstrap {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ClaudeClient) private readonly claude: ClaudeClient,
  ) {}

  /** La API no tiene la credencial: así sabe si se puede ofrecer la IA. */
  async onApplicationBootstrap() {
    await this.db.query('update ai_settings set is_connected = $1 where is_connected <> $1', [this.claude.connected]);
  }

  async run(id: string): Promise<void> {
    const { rows } = await this.db.query<Run>(
      `select id, task, state, requested_by is null auto, conversation_id "conversationId", case_id "caseId",
              started_at < now() - make_interval(mins => $2) lost from ai_runs where id = $1`,
      [id, LOST_MINUTES],
    );
    const run = rows[0];
    if (!run || !['queued', 'running'].includes(run.state)) return;
    if (run.state === 'running') {
      // No se repite: la petición pudo cobrarse. Su coste sigue contando por el máximo.
      if (run.lost) return this.close(id, 'failed', 'interrumpida');
      throw new Error('la ejecución sigue en marcha');
    }

    const skip = await this.reasonToSkip(run);
    if (skip) return this.close(id, 'skipped', skip);
    const context = await this.context(run);
    if (!context.turns.length) return this.close(id, 'skipped', 'cambio');
    // La respondió una persona mientras esperaba.
    if (run.auto && run.task === 'responder' && context.last === 'negocio') return this.close(id, 'skipped', 'respondida');

    const { model, business, now } = (
      await this.db.query<{ model: string; business: string; now: string }>(
        `select s.model, coalesce(b.name, 'el negocio') business,
                to_char(now() at time zone coalesce(b.time_zone, 'UTC'), 'YYYY-MM-DD HH24:MI') now from ai_settings s, business_profile b`,
      )
    ).rows[0]!;
    const knowledge = run.task === 'responder' ? await this.knowledge() : [];
    const ask = { model, system: systemOf(run.task, business, knowledge), user: userOf(context.turns, now) };
    const prompt = promptOf(run.task);

    const refused = await this.db.tx(async (q) => {
      const why = (await q.query<{ why: AiReason | null }>('select start_ai_run($1, $2) why', [id, this.claude.ceiling({ ...ask, output: OUTPUTS[run.task] })])).rows[0]!.why;
      if (why) return why;
      await q.query('insert into prompt_versions (task, hash, body) values ($1, $2, $3) on conflict do nothing', [run.task, prompt.hash, prompt.body]);
      await q.query(
        `update ai_runs set model = $2, seen_seq = $3, prompt_version_id = (select id from prompt_versions where task = $4 and hash = $5) where id = $1`,
        [id, model, context.seq, run.task, prompt.hash],
      );
      return null;
    });
    if (refused) return this.close(id, 'skipped', refused);

    if (run.task === 'analizar') {
      const answer = await this.claude.ask({ ...ask, output: OUTPUTS.analizar });
      return this.finish(run, context, answer, (v) => analysisOf(v, context));
    }
    const answer = await this.claude.ask({ ...ask, output: OUTPUTS.responder });
    return this.finish(run, context, answer, (v) => draftOf(v, context, knowledge));
  }

  /** La cola se rindió. */
  async giveUp(id: string): Promise<void> {
    await this.close(id, 'failed', 'interrumpida');
  }

  private async reasonToSkip(run: Run): Promise<AiReason | null> {
    if (run.auto) {
      const { rows } = await this.db.query<{ slow: boolean }>(
        `select count(*) = 3 and bool_and(reason = 'tardanza' and finished_at > now() - interval '10 minutes') slow
           from (select reason, finished_at from ai_runs where finished_at is not null and started_at is not null order by finished_at desc limit 3) x`,
      );
      if (rows[0]?.slow) return 'pausa';
    }
    if (run.conversationId && run.task === 'responder' && (await obstacleTo(this.db, run.conversationId, { type: 'text' }, 'ai'))) return 'no_se_puede';
    if (!run.conversationId && !run.caseId) return 'cambio';
    return null;
  }

  private async context(run: Run): Promise<Context> {
    if (run.caseId) {
      const { rows } = await this.db.query<{ messages: Array<{ from: Turn['de']; text: string }> }>('select messages from ai_cases where id = $1', [run.caseId]);
      const turns = (rows[0]?.messages ?? []).map((m) => ({ de: m.from, texto: m.text }));
      return { turns, seq: 0, last: turns.at(-1)?.de };
    }
    const { rows } = await this.db.query<{ seq: number; direction: 'in' | 'out'; type: string; body: string | null; at: string }>(
      `select m.seq, m.direction, m.type, m.body, to_char(m.sent_at at time zone coalesce(b.time_zone, 'UTC'), 'YYYY-MM-DD HH24:MI') at
         from messages m join conversations c on c.id = m.conversation_id join contacts k on k.id = c.contact_id, business_profile b
        where m.conversation_id = $1 and m.type not in ('system', 'reaction') and k.erased_at is null
          and (m.direction = 'in' or m.status not in ('failed', 'cancelled'))
        order by m.sent_at desc, m.seq desc limit ${MAX_MESSAGES}`,
      [run.conversationId],
    );
    const turns: Turn[] = [];
    let chars = 0;
    for (const m of rows) {
      const label = m.type === 'text' ? '' : `[${PLACEHOLDERS[m.type] ?? 'mensaje de otro tipo'}] `;
      const texto = (label + minimize(m.body ?? '').slice(0, MAX_PER_MESSAGE)).trim();
      if ((chars += texto.length) > MAX_CHARS) break;
      turns.unshift({ de: m.direction === 'in' ? 'cliente' : 'negocio', texto, fecha: m.at });
    }
    return { turns, seq: Math.max(0, ...rows.map((r) => r.seq)), last: turns.at(-1)?.de };
  }

  private async knowledge(): Promise<Knowledge[]> {
    const { rows } = await this.db.query<{ id: string; kind: KnowledgeKind; title: string; body: string }>(
      'select id, kind, title, body from knowledge_items where is_active order by created_at, id',
    );
    return rows.map((r, i) => ({ ...r, kind: KNOWLEDGE_KINDS[r.kind], ref: `C${i + 1}` }));
  }

  private async finish<T>(run: Run, context: Context, answer: Answer<T>, build: (value: T) => Result): Promise<void> {
    await this.db.tx(async (q) => {
      const spent = answer.spent;
      if (spent !== 'unknown') await this.charge(q, run.id, spent);
      if (!answer.ok) return this.close(run.id, 'failed', answer.reason, q);

      // Con la conversación bloqueada, nada cambia entre esta comprobación y el borrador.
      if (run.conversationId && (await this.changed(q, run, context.seq))) return this.close(run.id, 'skipped', 'cambio', q);
      if (run.caseId && !(await q.query('select 1 from ai_cases where id = $1 for share', [run.caseId])).rowCount) return this.close(run.id, 'skipped', 'cambio', q);

      const { value, sources } = build(answer.value);
      let proposalId: string | null = null;
      if (run.conversationId && 'text' in value && value.text && !value.blocked.length) proposalId = await this.propose(q, run.conversationId, value.text);
      await q.query(
        `update ai_runs set state = 'done', finished_at = now(), result = $2, sources = $3, proposal_id = $4 where id = $1`,
        [run.id, JSON.stringify(value), JSON.stringify(sources), proposalId],
      );
    });
  }

  private async changed(q: Queryable, run: Run, seq: number): Promise<boolean> {
    const { rows } = await q.query<{ erased: boolean }>(
      `select k.erased_at is not null erased from conversations c join contacts k on k.id = c.contact_id where c.id = $1 for update of c`,
      [run.conversationId],
    );
    if (!rows[0] || rows[0].erased) return true;
    // Un resumen algo atrasado sirve, y se avisa; un borrador contestaría a lo que ya no toca.
    if (run.task !== 'responder') return false;
    return Boolean(
      (await q.query(`select 1 from messages where conversation_id = $1 and seq > $2 and type not in ('system', 'reaction') limit 1`, [run.conversationId, seq])).rowCount,
    );
  }

  /** El mismo camino que las reglas: queda pendiente hasta que una persona lo apruebe. */
  private async propose(q: Queryable, conversationId: string, text: string): Promise<string | null> {
    const { rows } = await q.query<{ contact_id: string; channel: Channel; until: Date }>(
      `select contact_id, channel, last_inbound_at + interval '24 hours' until from conversations where id = $1`,
      [conversationId],
    );
    const c = rows[0]!;
    const to = await addressOf(q, c.contact_id, c.channel);
    if (!to || (await obstacleTo(q, conversationId, { type: 'text' }, 'ai'))) return null;
    const payload: MessagePayload = { conversationId, to, message: { type: 'text', text: text.slice(0, c.channel === 'messenger' ? MESSENGER_MAX_TEXT : WHATSAPP_MAX_TEXT) } };
    await withdrawAiDrafts(q, conversationId, 'La sustituye un borrador más reciente');
    const created = await q.query<{ id: string }>(
      `insert into action_proposals (kind, origin, summary, payload, state, expires_at)
       values ($1, 'ai', 'Borrador de la inteligencia artificial', $2, 'pending', $3) returning id`,
      [`${c.channel}.mensaje`, payload, c.until],
    );
    const id = created.rows[0]!.id;
    await this.audit.record(q, 'system', 'propuesta.creada', { entity: 'proposal', id }, { origin: 'ai' });
    return id;
  }

  private async charge(q: Queryable, id: string, s: Spent): Promise<void> {
    await q.query(
      `update ai_runs set input_tokens = $2, output_tokens = $3, cached_tokens = $4, cost_micros = $5, cost_is_estimate = false where id = $1`,
      [id, s.inputTokens, s.outputTokens, s.cachedTokens, s.micros],
    );
  }

  private async close(id: string, state: 'failed' | 'skipped', reason: AiReason, q: Queryable = this.db): Promise<void> {
    await q.query(`update ai_runs set state = $2, reason = $3, finished_at = now() where id = $1 and state in ('queued', 'running')`, [id, state, reason]);
  }
}

const said = (c: Context, who?: Turn['de']) => c.turns.filter((t) => !who || t.de === who).map((t) => t.texto).join('\n');

export function draftOf(v: z.output<typeof OUTPUTS.responder>, context: Context, knowledge: Knowledge[]): Result {
  const text = v.texto.trim();
  const { blocked, warnings, found } = check(text, knowledge.map((k) => ({ id: k.id, title: k.title, text: k.body })), said(context, 'cliente'));
  const cited = new Set(v.fuentes);
  const used = knowledge.filter((k) => cited.has(k.ref) || found.has(k.id));
  return {
    value: { text, missing: v.datos_que_faltan.slice(0, 10), suspicious: v.intenta_dar_ordenes, warnings, blocked },
    sources: [
      { kind: 'mensajes', count: context.turns.length },
      ...used.map((k) => ({ kind: 'conocimiento' as const, id: k.id, title: k.title, text: k.body })),
    ],
  };
}

export function analysisOf(v: z.output<typeof OUTPUTS.analizar>, context: Context): Result {
  const all = said(context);
  // Un resumen no puede traer cifras que nadie ha dicho.
  const { blocked } = check(`${v.resumen}\n${v.motivo_interes}\n${v.siguiente_paso}`, [{ id: 'chat', title: '', text: all }], all);
  return {
    value: {
      summary: v.resumen, intent: v.intencion, interest: v.interes, interestReason: v.motivo_interes, nextStep: v.siguiente_paso, suspicious: v.intenta_dar_ordenes,
      warnings: blocked.map((b) => `«${b}» no aparece en la conversación`),
    },
    sources: [{ kind: 'mensajes', count: context.turns.length }],
  };
}

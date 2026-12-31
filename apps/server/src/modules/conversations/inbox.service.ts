import { Inject, Injectable } from '@nestjs/common';
import { isOptOut, type Channel } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';
import { enqueueAi, withdrawAiDrafts } from '../ai/enqueue.js';
import { AuditService } from '../audit/audit.service.js';
import { ConsentsService } from '../crm/consents.service.js';
import { QUEUES } from '../jobs/queues.js';
import { openConversation } from './identity.js';
import { addressOf, type MessagePayload } from './outgoing.js';
import { pickRule } from './rules.engine.js';

const DAY = 86_400_000;

/** WhatsApp da un identificador; Messenger, una dirección. */
export interface IncomingFile {
  externalId?: string | undefined;
  url?: string | undefined;
  mime?: string | undefined;
  name?: string | undefined;
}
export interface Incoming {
  channel: Channel;
  contactId: string;
  externalId: string | null;
  type: string;
  body: string | null;
  payload?: unknown;
  media?: IncomingFile;
  replyTo?: string | undefined;
  at: Date;
}

/** Lo que tienen en común los dos canales al recibir: guardar, contar y preparar borradores. */
@Injectable()
export class InboxService {
  constructor(
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ConsentsService) private readonly consents: ConsentsService,
  ) {}

  async receive(q: Queryable, m: Incoming): Promise<void> {
    const conversationId = await openConversation(q, m.contactId, m.channel);
    const { rows } = await q.query<{ others: boolean }>(
      `select exists (select 1 from messages where conversation_id = $1 and direction = 'in' and type <> 'system') others`,
      [conversationId],
    );
    await this.save(q, conversationId, m, 'in');
    // Un aviso del sistema no lo escribió la persona: no abre la ventana para responder.
    const written = m.type !== 'system';
    await q.query(
      `update conversations
          set last_message_at = greatest(last_message_at, $2),
              last_inbound_at = case when $3 then greatest(last_inbound_at, $2) else last_inbound_at end,
              unread_count = unread_count + $3::int,
              is_archived = is_archived and not $3
        where id = $1`,
      [conversationId, m.at, written],
    );
    if (m.type === 'text' && isOptOut(m.body)) {
      await this.consents.record(q, 'system', { contactId: m.contactId, channel: m.channel, granted: false, source: 'mensaje', evidence: m.body?.slice(0, 200), at: m.at });
      return;
    }
    if (!written || Date.now() - m.at.getTime() >= DAY) return;
    const byRule = await this.draft(q, m, conversationId, !rows[0]!.others);
    await this.askAi(q, m, conversationId, byRule);
  }

  /** Si la IA está apagada, sin conectar o en su tope, no se apunta nada y todo sigue igual. */
  private async askAi(q: Queryable, m: Incoming, conversationId: string, byRule: boolean): Promise<void> {
    const { rows } = await q.query<{ draft: boolean; analysis: boolean }>(
      `select s.auto_draft draft, s.auto_analysis analysis from ai_settings s, contacts k
        where k.id = $1 and not k.is_blocked and ai_unavailable() is null`,
      [m.contactId],
    );
    if (!rows[0] || m.type === 'reaction') return;
    if (rows[0].analysis) await enqueueAi(q, { conversationId }, 'analizar', null);
    if (rows[0].draft && !byRule) await enqueueAi(q, { conversationId }, 'responder', null);
  }

  /** Algo que el equipo escribió desde Facebook. Se anota para que la conversación se entienda. */
  async external(q: Queryable, m: Incoming): Promise<void> {
    const conversationId = await openConversation(q, m.contactId, m.channel);
    await this.save(q, conversationId, m, 'out');
    await q.query('update conversations set last_message_at = greatest(last_message_at, $2) where id = $1', [conversationId, m.at]);
    await withdrawAiDrafts(q, conversationId, 'Respondió una persona desde Facebook');
  }

  private async save(q: Queryable, conversationId: string, m: Incoming, direction: 'in' | 'out'): Promise<void> {
    const fileId = m.media ? await this.file(q, m.media) : null;
    await q.query(
      `insert into messages (conversation_id, external_id, direction, is_external, type, body, payload, file_id, reply_to, status, sent_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        conversationId, m.externalId, direction, direction === 'out', m.type, m.body, m.payload === undefined ? null : JSON.stringify(m.payload),
        fileId, m.replyTo ?? null, direction === 'in' ? 'received' : 'sent', m.at,
      ],
    );
  }

  /** Las reglas nunca envían: dejan un borrador para que lo apruebe una persona. */
  private async draft(q: Queryable, m: Incoming, conversationId: string, isFirst: boolean): Promise<boolean> {
    const { rows } = await q.query<{ blocked: boolean }>('select is_blocked blocked from contacts where id = $1', [m.contactId]);
    if (rows[0]?.blocked) return false;
    const rule = await pickRule(q, { contactId: m.contactId, text: m.body, isFirst });
    const to = rule && (await addressOf(q, m.contactId, m.channel));
    if (!rule || !to) return false;
    const payload: MessagePayload = { conversationId, to, message: { type: 'text', text: rule.replyText } };
    const created = await q.query<{ id: string }>(
      `insert into action_proposals (kind, origin, summary, payload, state, expires_at)
       values ($1, 'rule', $2, $3, 'pending', $4) returning id`,
      [`${m.channel}.mensaje`, `Regla «${rule.name}»`, payload, new Date(m.at.getTime() + DAY)],
    );
    await this.audit.record(q, 'system', 'propuesta.creada', { entity: 'proposal', id: created.rows[0]!.id }, { rule: rule.id });
    return true;
  }

  private async file(q: Queryable, f: IncomingFile): Promise<string> {
    const known = Boolean(f.externalId ?? f.url);
    const { rows } = await q.query<{ id: string }>(
      `insert into files (external_id, source_url, mime, name, state) values ($1, $2, $3, $4, $5) returning id`,
      [f.externalId ?? null, f.url ?? null, f.mime ?? 'application/octet-stream', f.name?.slice(0, 200) ?? null, known ? 'pending' : 'error'],
    );
    const id = rows[0]!.id;
    if (known) await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.files, id]);
    return id;
  }
}

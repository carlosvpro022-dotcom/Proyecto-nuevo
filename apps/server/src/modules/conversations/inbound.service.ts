import { Inject, Injectable } from '@nestjs/common';
import { Db, type Queryable } from '../../common/db.js';
import { META_CONFIG, type MetaConfig } from '../../common/config.js';
import { ExecutionService } from '../approvals/execution.service.js';
import { AuditService } from '../audit/audit.service.js';
import { QUEUES } from '../jobs/queues.js';
import type { InboundMedia, InboundMessage, InboundStatus, WebhookBody, WebhookValue } from '../meta/whatsapp.types.js';
import { changeIdentity, lockIdentities, openConversation, resolveContact } from './identity.js';
import { addressOf, type WhatsAppPayload } from './outgoing.js';
import { pickRule } from './rules.engine.js';

const MEDIA = ['image', 'video', 'audio', 'document', 'sticker'] as const;
const DAY = 86_400_000;

/** Convierte los avisos guardados en conversaciones. Repetir un aviso no cambia nada. */
@Injectable()
export class InboundService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(META_CONFIG) private readonly meta: MetaConfig | null,
    @Inject(ExecutionService) private readonly executions: ExecutionService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async process(eventId: string): Promise<void> {
    await this.db.tx(async (q) => {
      await lockIdentities(q);
      const { rows } = await q.query<{ body: WebhookBody | null }>(
        'select body from webhook_events where id = $1 and processed_at is null for update',
        [eventId],
      );
      const body = rows[0]?.body;
      if (!body) return;
      for (const change of (body.entry ?? []).flatMap((e) => e.changes ?? [])) {
        if (change.field === 'messages' && change.value && this.isOurs(change.value)) await this.apply(q, change.value);
      }
      await q.query('update webhook_events set processed_at = now() where id = $1', [eventId]);
    });
  }

  private isOurs(value: WebhookValue): boolean {
    const id = value.metadata?.phone_number_id;
    return !this.meta || !id || id === this.meta.WHATSAPP_PHONE_NUMBER_ID;
  }

  private async apply(q: Queryable, value: WebhookValue): Promise<void> {
    for (const m of value.messages ?? []) await this.message(q, value, m);
    for (const s of value.statuses ?? []) await this.status(q, value, s);
  }

  private async message(q: Queryable, value: WebhookValue, m: InboundMessage): Promise<void> {
    // Los grupos no forman parte de esta versión.
    if (!m.id || (!m.from && !m.from_user_id) || m.group_id) return;
    if (m.type === 'reaction') {
      await q.query('update messages set customer_reaction = $2 where external_id = $1', [
        m.reaction?.message_id ?? '',
        m.reaction?.emoji || null,
      ]);
      return;
    }
    if ((await q.query('select 1 from messages where external_id = $1', [m.id])).rowCount) return;

    const from = { phone: m.from, userId: m.from_user_id };
    const change = m.type === 'system' ? m.system : undefined;
    const profile = value.contacts?.find((c) => (m.from_user_id ? c.user_id === m.from_user_id : c.wa_id === m.from))?.profile;
    const contactId =
      change?.type === 'user_changed_number' || change?.type === 'user_changed_user_id'
        ? await changeIdentity(q, { phone: m.from, userId: change.previous_user_id }, { phone: change.wa_id, userId: change.user_id })
        : await resolveContact(q, from, profile?.name);
    const conversationId = await openConversation(q, contactId);

    const at = time(m.timestamp);
    const { rows } = await q.query<{ others: boolean }>(
      `select exists (select 1 from messages where conversation_id = $1 and direction = 'in' and type <> 'system') others`,
      [conversationId],
    );
    const { type, body, payload, media } = read(m);
    const fileId = media ? await this.file(q, media) : null;
    await q.query(
      `insert into messages (conversation_id, external_id, direction, type, body, payload, file_id, reply_to, status, sent_at)
       values ($1, $2, 'in', $3, $4, $5, $6, $7, 'received', $8)`,
      [conversationId, m.id, type, body, payload === undefined ? null : JSON.stringify(payload), fileId, m.context?.id ?? null, at],
    );
    // Un aviso del sistema no lo escribió la persona: no abre la ventana de 24 h.
    const written = type !== 'system';
    await q.query(
      `update conversations
          set last_message_at = greatest(last_message_at, $2),
              last_inbound_at = case when $3 then greatest(last_inbound_at, $2) else last_inbound_at end,
              unread_count = unread_count + $3::int,
              is_archived = is_archived and not $3
        where id = $1`,
      [conversationId, at, written],
    );
    if (written && Date.now() - at.getTime() < DAY) await this.draft(q, contactId, conversationId, body, !rows[0]!.others, at);
  }

  /** Las reglas nunca envían: dejan un borrador para que lo apruebe una persona. */
  private async draft(q: Queryable, contactId: string, conversationId: string, text: string | null, isFirst: boolean, at: Date) {
    const { rows } = await q.query<{ blocked: boolean }>('select is_blocked blocked from contacts where id = $1', [contactId]);
    if (rows[0]?.blocked) return;
    const rule = await pickRule(q, { contactId, text, isFirst });
    const to = rule && (await addressOf(q, contactId));
    if (!rule || !to) return;
    const payload: WhatsAppPayload = { conversationId, to, message: { type: 'text', text: rule.replyText } };
    const created = await q.query<{ id: string }>(
      `insert into action_proposals (kind, origin, summary, payload, state, expires_at)
       values ('whatsapp.mensaje', 'rule', $1, $2, 'pending', $3) returning id`,
      [`Regla «${rule.name}»`, payload, new Date(at.getTime() + DAY)],
    );
    await this.audit.record(q, 'system', 'propuesta.creada', { entity: 'proposal', id: created.rows[0]!.id }, { rule: rule.id });
  }

  private async file(q: Queryable, media: InboundMedia): Promise<string> {
    const { rows } = await q.query<{ id: string }>(
      `insert into files (external_id, mime, name, state) values ($1, $2, $3, $4) returning id`,
      [media.id ?? null, media.mime_type ?? 'application/octet-stream', media.filename?.slice(0, 200) ?? null, media.id ? 'pending' : 'error'],
    );
    const id = rows[0]!.id;
    if (media.id) await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.files, id]);
    return id;
  }

  private async status(q: Queryable, value: WebhookValue, s: InboundStatus): Promise<void> {
    if (!s.id || !s.status || !['sent', 'delivered', 'read', 'failed'].includes(s.status)) return;
    const e = s.errors?.[0];
    const error = s.status === 'failed' ? (e?.error_data?.details ?? e?.message ?? e?.title ?? 'WhatsApp no pudo entregarlo') : null;
    await q.query(
      `insert into message_status_events (external_id, status, error, pricing, at) values ($1, $2, $3, $4, $5)
       on conflict (external_id, status) do nothing`,
      [s.id, s.status, error?.slice(0, 500) ?? null, s.pricing ?? null, time(s.timestamp)],
    );
    // Prueba de que salió, aunque se cortara la respuesta del envío.
    if (s.biz_opaque_callback_data) await this.executions.confirm(q, s.biz_opaque_callback_data, s.id);
    await q.query('select apply_message_status($1)', [s.id]);

    // Un envío a un teléfono es la ocasión de conocer el identificador de la persona.
    const contact = value.contacts?.[0];
    const userId = s.recipient_user_id ?? contact?.user_id;
    const phone = s.recipient_id ?? contact?.wa_id;
    if (userId && phone) {
      const known = await q.query(
        `select 1 from messages m join conversations c on c.id = m.conversation_id
           join contact_identities i on i.contact_id = c.contact_id and i.kind = 'phone' and i.value = $2 and i.is_current
          where m.external_id = $1`,
        [s.id, phone],
      );
      if (known.rowCount) await resolveContact(q, { phone, userId });
    }
  }
}

/**
 * WhatsApp da segundos enteros: se toma el final del segundo para que una
 * respuesta inmediata no aparezca antes que nuestro mensaje. Nunca en el futuro.
 */
function time(seconds: string | undefined): Date {
  const ms = Number(seconds) * 1000 + 999;
  return new Date(Number.isFinite(ms) && ms > 999 ? Math.min(ms, Date.now()) : Date.now());
}

function read(m: InboundMessage): { type: string; body: string | null; payload?: unknown; media?: InboundMedia } {
  const type = m.type ?? 'unsupported';
  const kind = MEDIA.find((k) => k === type);
  if (kind) return { type, body: m[kind]?.caption ?? null, media: m[kind] ?? {} };
  switch (type) {
    case 'text':
      return { type, body: m.text?.body ?? '' };
    case 'button':
      return { type: 'text', body: m.button?.text ?? '' };
    case 'interactive':
      return { type: 'text', body: m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? null, payload: m.interactive };
    case 'location':
      return { type, body: m.location?.name ?? m.location?.address ?? null, payload: m.location };
    case 'contacts':
      return { type, body: null, payload: m.contacts };
    case 'order':
      return { type, body: m.order?.text ?? null, payload: m.order };
    case 'system':
      return { type, body: m.system?.body ?? null };
    default:
      return { type: 'unsupported', body: null };
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { Db, type Queryable } from '../../common/db.js';
import { META_CONFIG, type MetaConfig } from '../../common/config.js';
import { ExecutionService } from '../approvals/execution.service.js';
import type { InboundMessage, InboundStatus, WebhookBody, WebhookValue } from '../meta/whatsapp.types.js';
import { ConsentsService } from '../crm/consents.service.js';
import { FacebookInbound, type PageWebhook } from './facebook.inbound.js';
import { changeIdentity, lockIdentities, resolveContact } from './identity.js';
import { InboxService, type IncomingFile } from './inbox.service.js';
import { recordTouch } from './touches.js';

const MEDIA = ['image', 'video', 'audio', 'document', 'sticker'] as const;

/** Convierte los avisos guardados en conversaciones. Repetir un aviso no cambia nada. */
@Injectable()
export class InboundService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(META_CONFIG) private readonly meta: MetaConfig,
    @Inject(ExecutionService) private readonly executions: ExecutionService,
    @Inject(InboxService) private readonly inbox: InboxService,
    @Inject(FacebookInbound) private readonly facebook: FacebookInbound,
    @Inject(ConsentsService) private readonly consents: ConsentsService,
  ) {}

  async process(eventId: string): Promise<void> {
    await this.db.tx(async (q) => {
      await lockIdentities(q);
      const { rows } = await q.query<{ body: WebhookBody | PageWebhook | null }>(
        'select body from webhook_events where id = $1 and processed_at is null for update',
        [eventId],
      );
      const body = rows[0]?.body;
      if (!body) return;
      if (body.object === 'page') await this.facebook.apply(q, body as PageWebhook);
      else {
        for (const change of ((body as WebhookBody).entry ?? []).flatMap((e) => e.changes ?? [])) {
          if (!change.value || !this.isOurs(change.value)) continue;
          if (change.field === 'messages') await this.apply(q, change.value);
          if (change.field === 'user_preferences') await this.preferences(q, change.value);
        }
      }
      await q.query('update webhook_events set processed_at = now() where id = $1', [eventId]);
    });
  }

  private isOurs(value: WebhookValue): boolean {
    const id = value.metadata?.phone_number_id;
    return !this.meta.whatsapp || !id || id === this.meta.whatsapp.phoneNumberId;
  }

  private async preferences(q: Queryable, value: WebhookValue): Promise<void> {
    for (const p of value.user_preferences ?? []) {
      if (p.category !== 'marketing_messages' || (p.value !== 'stop' && p.value !== 'resume') || (!p.wa_id && !p.user_id)) continue;
      const contactId = await resolveContact(q, 'whatsapp', { phone: p.wa_id, userId: p.user_id });
      await this.consents.record(q, 'system', {
        contactId, channel: 'whatsapp', granted: p.value === 'resume', source: 'whatsapp', at: time(String(p.timestamp ?? '')),
      });
    }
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
        : await resolveContact(q, 'whatsapp', from, profile?.name);
    const at = time(m.timestamp);
    await this.inbox.receive(q, { channel: 'whatsapp', contactId, externalId: m.id, ...read(m), replyTo: m.context?.id, at });
    if (m.referral?.source_type === 'ad') {
      await recordTouch(q, { contactId, channel: 'whatsapp', ref: m.id, adId: m.referral.source_id, title: m.referral.headline, clickId: m.referral.ctwa_clid, at });
    }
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
      if (known.rowCount) await resolveContact(q, 'whatsapp', { phone, userId });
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

function read(m: InboundMessage): { type: string; body: string | null; payload?: unknown; media?: IncomingFile } {
  const type = m.type ?? 'unsupported';
  const kind = MEDIA.find((k) => k === type);
  const media = kind && m[kind];
  if (kind) return { type, body: media?.caption ?? null, media: { externalId: media?.id, mime: media?.mime_type, name: media?.filename } };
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

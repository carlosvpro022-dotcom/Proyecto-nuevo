import { Inject, Injectable } from '@nestjs/common';
import { META_CONFIG, type MetaConfig } from '../../common/config.js';
import type { Queryable } from '../../common/db.js';
import { ExecutionService } from '../approvals/execution.service.js';
import { QUEUES } from '../jobs/queues.js';
import { resolveContact } from './identity.js';
import { InboxService, type Incoming } from './inbox.service.js';
import { recordTouch } from './touches.js';

/** Lo que usamos de los avisos de la página. Todo es opcional: lo escribe un tercero. */
export interface PageWebhook {
  object?: string;
  entry?: Array<{ id?: string; messaging?: MessagingEvent[]; changes?: Array<{ field?: string; value?: FeedChange }> }>;
}
interface MessagingEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number | string;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    metadata?: string;
    reply_to?: { mid?: string };
    attachments?: Attachment[];
    referral?: Referral;
  };
  postback?: { mid?: string; title?: string; referral?: Referral };
  /** Quien ya tenía conversación la reabre desde un anuncio. */
  referral?: Referral;
  reaction?: { mid?: string; action?: string; emoji?: string };
  delivery?: { watermark?: number };
  read?: { watermark?: number };
}
interface Referral {
  source?: string;
  ad_id?: string;
  ads_context_data?: { ad_title?: string };
}
interface Attachment {
  type?: string;
  payload?: { url?: string; title?: string };
}
interface FeedChange {
  item?: string;
  verb?: string;
  post_id?: string;
  comment_id?: string;
  parent_id?: string;
  from?: { id?: string; name?: string };
  message?: string;
  created_time?: number | string;
  published?: number;
}

const MEDIA: Record<string, string> = { image: 'image', video: 'video', audio: 'audio', file: 'document', sticker: 'image' };
const POSTS = ['post', 'status', 'photo', 'video', 'share', 'link'];

/** Avisos de la página: mensajes de Messenger y comentarios. */
@Injectable()
export class FacebookInbound {
  constructor(
    @Inject(META_CONFIG) private readonly meta: MetaConfig,
    @Inject(ExecutionService) private readonly executions: ExecutionService,
    @Inject(InboxService) private readonly inbox: InboxService,
  ) {}

  async apply(q: Queryable, body: PageWebhook): Promise<void> {
    for (const entry of body.entry ?? []) {
      if (!entry.id || (this.meta.page && entry.id !== this.meta.page.id)) continue;
      for (const event of entry.messaging ?? []) await this.messaging(q, event);
      for (const c of entry.changes ?? []) if (c.field === 'feed' && c.value) await this.feed(q, entry.id, c.value);
    }
  }

  private async messaging(q: Queryable, e: MessagingEvent): Promise<void> {
    if (e.reaction) {
      await q.query('update messages set customer_reaction = $2 where external_id = $1', [
        e.reaction.mid ?? '',
        e.reaction.action === 'react' ? (e.reaction.emoji ?? null) : null,
      ]);
      return;
    }
    if (e.delivery ?? e.read) return this.watermark(q, e);

    const echo = e.message?.is_echo === true;
    const person = echo ? e.recipient?.id : e.sender?.id;
    const referral = e.referral ?? e.message?.referral ?? e.postback?.referral;
    if (person && !echo && referral?.source === 'ADS') {
      await recordTouch(q, {
        contactId: await resolveContact(q, 'messenger', { userId: person }), channel: 'messenger', ref: e.message?.mid ?? e.postback?.mid ?? `anuncio-${person}-${e.timestamp}`,
        adId: referral.ad_id, title: referral.ads_context_data?.ad_title, at: time(e.timestamp),
      });
    }
    const mid = e.message?.mid ?? e.postback?.mid ?? (e.postback ? `postback-${person}-${e.timestamp}` : undefined);
    if (!person || !mid) return;
    // Lleva la marca de una ejecución nuestra: es un envío ya registrado.
    if (echo && e.message?.metadata && (await this.isOurs(q, e.message.metadata, mid))) return;
    if ((await q.query('select 1 from messages where external_id = $1', [mid])).rowCount) return;

    const parts = e.message ? read(e.message) : [{ type: 'text', body: e.postback?.title ?? '' }];
    const contactId = await resolveContact(q, 'messenger', { userId: person });
    for (const [i, part] of parts.entries()) {
      const m: Incoming = {
        channel: 'messenger', contactId, externalId: i === 0 ? mid : null, ...part, replyTo: e.message?.reply_to?.mid, at: time(e.timestamp),
      };
      await (echo ? this.inbox.external(q, m) : this.inbox.receive(q, m));
    }
    const { rows } = await q.query('select 1 from contacts where id = $1 and profile_name is null', [contactId]);
    if (rows.length) await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.profiles, contactId]);
  }

  private async isOurs(q: Queryable, executionId: string, mid: string): Promise<boolean> {
    const { rowCount } = await q.query('select 1 from outbound_executions where id::text = $1', [executionId]);
    if (rowCount) await this.executions.confirm(q, executionId, mid);
    return Boolean(rowCount);
  }

  /** «Todo lo anterior a esta hora está entregado (o leído)». */
  private async watermark(q: Queryable, e: MessagingEvent): Promise<void> {
    const until = time(e.read?.watermark ?? e.delivery?.watermark);
    const { rows } = await q.query<{ id: string }>(
      `update conversations c set ${e.read ? 'read_until' : 'delivered_until'} = greatest(${e.read ? 'read_until' : 'delivered_until'}, $2)
         from contact_identities i
        where i.contact_id = c.contact_id and i.channel = 'messenger' and c.channel = 'messenger' and i.value = $1 returning c.id`,
      [e.sender?.id ?? '', until],
    );
    if (rows[0]) await q.query('select apply_watermarks($1)', [rows[0].id]);
  }

  private async feed(q: Queryable, pageId: string, c: FeedChange): Promise<void> {
    if (!c.post_id) return;
    const removed = c.verb === 'remove';
    if (c.item === 'comment' && c.comment_id) {
      if (removed) {
        await q.query('update page_comments set removed_at = now() where external_id = $1 or parent_external_id = $1', [c.comment_id]);
      } else if (c.verb === 'add' || c.verb === 'edited' || c.verb === 'edit') {
        await q.query(
          `insert into page_comments (external_id, post_external_id, parent_external_id, author_name, from_page, message, commented_at)
           values ($1, $2, $3, $4, $5, $6, $7)
           on conflict (external_id) do update set message = case when $8 then $6 else page_comments.message end,
                                                   author_name = coalesce(page_comments.author_name, $4)`,
          [
            c.comment_id, c.post_id, c.parent_id && c.parent_id !== c.post_id ? c.parent_id : null, c.from?.name ?? null,
            c.from?.id === pageId, c.message ?? null, time(c.created_time), c.verb !== 'add',
          ],
        );
      }
      return;
    }
    if (!c.item || !POSTS.includes(c.item)) return;
    if (removed) await q.query('update page_posts set removed_at = now() where external_id = $1', [c.post_id]);
    else if (c.verb === 'edited' || c.verb === 'edit') {
      await q.query('update page_posts set message = $2 where external_id = $1', [c.post_id, c.message ?? null]);
    } else if (c.verb === 'add' && c.from?.id === pageId && c.published !== 0) {
      // El enlace y la imagen llegan con la siguiente lectura de la página.
      await q.query(
        `insert into page_posts (external_id, message, published_at) values ($1, $2, $3) on conflict (external_id) do nothing`,
        [c.post_id, c.message ?? null, time(c.created_time)],
      );
    }
  }
}

/** Messenger da milisegundos; la página, segundos o una fecha escrita. Nunca en el futuro. */
function time(value: number | string | undefined): Date {
  const n = Number(value);
  const ms = Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(String(value));
  return new Date(ms > 0 ? Math.min(ms, Date.now()) : Date.now());
}

/** Un mensaje puede traer varios adjuntos: cada uno se muestra por separado. */
function read(m: NonNullable<MessagingEvent['message']>): Array<Pick<Incoming, 'type' | 'body' | 'media'>> {
  const parts: Array<Pick<Incoming, 'type' | 'body' | 'media'>> = (m.attachments ?? []).map((a) => {
    const type = MEDIA[a.type ?? ''];
    const url = a.payload?.url;
    if (type) return { type, body: null, media: { url, name: type === 'document' ? fileName(url) : undefined } };
    const shared = [a.payload?.title, url].filter(Boolean).join('\n');
    return shared ? { type: 'text', body: shared } : { type: 'unsupported', body: null };
  });
  if (!m.text) return parts.length ? parts : [{ type: 'unsupported', body: null }];
  // Un enlace llega también como adjunto: basta el texto.
  return [{ type: 'text', body: m.text }, ...parts.filter((p) => p.media)];
}

function fileName(url: string | undefined): string | undefined {
  try {
    return decodeURIComponent(new URL(url ?? '').pathname.split('/').pop() ?? '') || undefined;
  } catch {
    return undefined;
  }
}

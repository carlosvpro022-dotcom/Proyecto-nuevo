import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  mediaKind, MESSENGER_MAX_BYTES, MESSENGER_MAX_TEXT, renderTemplate, templateFields,
  type Channel, type Conversation, type ConversationStats, type Message, type OutgoingMessage, type SendMessage, type User,
} from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { obstacleTo } from '../approvals/obstacles.js';
import { ProposalsService } from '../approvals/proposals.service.js';
import { withdrawAiDrafts } from '../ai/enqueue.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { LibraryService } from '../meta/library.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { CONTACT_JSON, like, PHONE_JOIN, viewerParams, VISIBLE } from './access.js';
import { lockIdentities, openConversation, resolveContact } from './identity.js';
import { addressOf, type MessagePayload, type StoredMessage } from './outgoing.js';

export type PersonActor = Actor & { user: User };

const PAGE = 50;
const SELECT = `
  select c.id, c.channel, ${CONTACT_JSON} contact,
         case when u.id is null then null else jsonb_build_object('id', u.id, 'name', u.name) end "assignedTo",
         c.last_message_at "lastMessageAt", m.last "lastMessage", c.unread_count "unreadCount",
         c.is_archived "isArchived", c.is_pinned "isPinned", c.is_muted "isMuted",
         c.last_inbound_at + interval '24 hours' "windowClosesAt",
         case when c.channel = 'messenger' and f.messenger_human_agent then c.last_inbound_at + interval '7 days' end "extendedUntil",
         (select count(*) from action_proposals p where p.conversation_id = c.id and p.state = 'pending' and p.expires_at > now()) "pendingDrafts"
    from conversations c
    cross join system_flags f
    join contacts k on k.id = c.contact_id and k.merged_into is null and k.erased_at is null
    ${PHONE_JOIN}
    left join users u on u.id = c.assigned_to
    left join lateral (
      select jsonb_build_object('body', left(body, 200), 'type', type, 'direction', direction, 'status', status) last
        from messages where conversation_id = c.id order by sent_at desc, seq desc limit 1) m on true
   where ${VISIBLE}`;

export interface ConversationFilter {
  q: string;
  labelId?: string | undefined;
  unread: boolean;
  archived: boolean;
  mine: boolean;
  channel?: Channel | undefined;
}

@Injectable()
export class ConversationsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Inject(ProposalsService) private readonly proposals: ProposalsService,
    @Inject(LibraryService) private readonly library: LibraryService,
  ) {}

  async list(viewer: User, f: ConversationFilter): Promise<Conversation[]> {
    const { rows } = await this.db.query<Conversation>(
      `${SELECT}
         and c.is_archived = $3 and (not $4 or c.unread_count > 0) and (not $5 or c.assigned_to = $2)
         and ($6::uuid is null or exists (select 1 from contact_labels x where x.contact_id = k.id and x.label_id = $6))
         and ($7 = '' or concat_ws(' ', k.name, k.profile_name, i.phone) ilike $8
              or exists (select 1 from messages x where x.conversation_id = c.id and x.body ilike $8))
         and ($9::text is null or c.channel = $9)
       order by c.is_pinned desc, c.last_message_at desc nulls last limit 300`,
      [...viewerParams(viewer), f.archived, f.unread, f.mine, f.labelId ?? null, f.q, like(f.q), f.channel ?? null],
    );
    return rows;
  }

  get(viewer: User, id: string): Promise<Conversation> {
    return this.find(this.db, viewer, id);
  }

  async messages(viewer: User, id: string, before?: string): Promise<Message[]> {
    await this.find(this.db, viewer, id);
    const { rows } = await this.db.query<Message>(
      `select m.id, m.seq, m.direction, m.type, m.body, m.payload, m.status, m.error, m.sent_at "sentAt",
              m.proposal_id "proposalId", m.external_id is not null addressable,
              m.customer_reaction "customerReaction", m.own_reaction "ownReaction",
              u.name "authorName", m.is_external "isExternal",
              case when x.id is null then null
                   else jsonb_build_object('body', left(x.body, 200), 'type', x.type, 'direction', x.direction) end quoted,
              case when f.id is null then null
                   else jsonb_build_object('id', f.id, 'mime', f.mime, 'name', f.name, 'size', f.size, 'state', f.state) end file
         from messages m
         left join approvals a on a.proposal_id = m.proposal_id
         left join users u on u.id = a.approved_by
         left join messages x on x.external_id = m.reply_to and x.conversation_id = m.conversation_id
         left join files f on f.id = m.file_id
        where m.conversation_id = $1
          and ($2::uuid is null or (m.sent_at, m.seq) < (select sent_at, seq from messages where id = $2 and conversation_id = $1))
        order by m.sent_at desc, m.seq desc limit ${PAGE}`,
      [id, before ?? null],
    );
    return rows.reverse();
  }

  async open(actor: PersonActor, phone: string, name?: string): Promise<Conversation> {
    return this.db.tx(async (q) => {
      await lockIdentities(q);
      const contactId = await resolveContact(q, 'whatsapp', { phone });
      const id = await openConversation(q, contactId, 'whatsapp');
      const { rows } = await q.query<{ name: string | null }>(
        `select u.name from conversations c join users u on u.id = c.assigned_to where c.id = $1 and c.assigned_to <> $2`,
        [id, actor.id],
      );
      if (rows[0] && actor.user.role === 'asesor') throw new ConflictException(`Esa conversación la lleva ${rows[0].name}`);
      if (name) await q.query('update contacts set name = coalesce(name, $2) where id = $1', [contactId, name]);
      await q.query('update conversations set is_archived = false, last_message_at = coalesce(last_message_at, now()) where id = $1', [id]);
      await this.audit.record(q, actor, 'conversacion.abierta', { entity: 'conversation', id });
      return this.find(q, actor.user, id);
    });
  }

  async update(viewer: User, id: string, v: { isArchived?: boolean | undefined; isPinned?: boolean | undefined; isMuted?: boolean | undefined }) {
    return this.db.tx(async (q) => {
      await this.lock(q, viewer, id);
      await q.query(
        `update conversations set is_archived = coalesce($2, is_archived), is_pinned = coalesce($3, is_pinned),
                is_muted = coalesce($4, is_muted) where id = $1`,
        [id, v.isArchived ?? null, v.isPinned ?? null, v.isMuted ?? null],
      );
      return this.find(q, viewer, id);
    });
  }

  /** Personas a las que se puede asignar una conversación. */
  async team(): Promise<Array<{ id: string; name: string }>> {
    return (await this.db.query<{ id: string; name: string }>(`select id, name from users where status = 'active' order by name`)).rows;
  }

  async assign(actor: PersonActor, id: string, from: string | null, to: string | null): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      const current = await this.lock(q, actor.user, id);
      if (current.assigned_to !== from) throw new ConflictException({ message: 'Otra persona acaba de cambiar el responsable', code: 'assigned' });
      if (to) {
        const { rowCount } = await q.query(`select 1 from users where id = $1 and status = 'active'`, [to]);
        if (!rowCount) throw new BadRequestException('Esa persona no está activa');
      }
      await q.query('update conversations set assigned_to = $2 where id = $1', [id, to]);
      await this.audit.record(q, actor, 'conversacion.asignada', { entity: 'conversation', id }, { from, to });
      return { ok: true };
    });
  }

  /** Una persona abrió la conversación: el cliente ve los tics azules, y solo entonces. */
  async markRead(actor: PersonActor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      const running = await this.settings.isRunning(q);
      const c = await this.lock(q, actor.user, id);
      if (!c.unread_count) return { ok: true };
      await q.query('update conversations set unread_count = 0 where id = $1', [id]);
      const { rows } = await q.query<{ external_id: string }>(
        `select external_id from messages where conversation_id = $1 and direction = 'in' and external_id is not null and type <> 'system'
          order by sent_at desc, seq desc limit 1`,
        [id],
      );
      if (rows[0] && running && !c.is_blocked) {
        await this.proposals.sendNow(q, actor, randomUUID(), `${c.channel}.lectura`, 'Confirmación de lectura', {
          conversationId: id,
          to: await addressOf(q, c.contact_id, c.channel),
          messageId: rows[0].external_id,
        });
      }
      return { ok: true };
    });
  }

  /** Vuelve a marcarla como pendiente en el panel. Fuera no cambia nada. */
  async markUnread(viewer: User, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      await this.lock(q, viewer, id);
      await q.query('update conversations set unread_count = greatest(unread_count, 1) where id = $1', [id]);
      return { ok: true };
    });
  }

  async send(actor: PersonActor, id: string, input: SendMessage): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      await this.settings.assertRunning(q);
      const c = await this.lock(q, actor.user, id);
      // Doble clic o reintento de red: el mensaje ya está registrado.
      const known = await q.query<{ conversation_id: string; created_by: string }>(
        'select conversation_id, created_by from action_proposals where id = $1',
        [input.id],
      );
      if (known.rows[0]) {
        if (known.rows[0].conversation_id !== id || known.rows[0].created_by !== actor.id) throw new ConflictException('Identificador ya usado');
        return { id: input.id };
      }

      const message = await (c.channel === 'whatsapp' ? this.prepare(q, actor, id, input.message) : this.forMessenger(q, actor, id, input.message));
      const obstacle = await obstacleTo(q, id, message, 'human');
      if (obstacle) throw new ConflictException(obstacle);
      if (!input.force && message.type !== 'reaction') await this.assertNobodyAnswered(q, actor, id, input.seenSeq);

      const to = await addressOf(q, c.contact_id, c.channel);
      if (!to) throw new ConflictException('No hay forma de escribir a este contacto');
      const payload: MessagePayload = { conversationId: id, to, message };
      await this.proposals.sendNow(q, actor, input.id, `${c.channel}.mensaje`, 'Mensaje escrito por una persona', payload);
      if (message.type !== 'reaction') await withdrawAiDrafts(q, id, 'Respondió una persona');
      await this.audit.record(q, actor, 'mensaje.enviado', { entity: 'proposal', id: input.id }, { type: message.type, conversationId: id });
      return { id: input.id };
    });
  }

  private async assertNobodyAnswered(q: Queryable, actor: Actor, id: string, seenSeq: number): Promise<void> {
    const { rows } = await q.query<{ name: string }>(
      `select coalesce(u.name, 'Alguien desde Facebook') as name
         from messages m left join approvals a on a.proposal_id = m.proposal_id left join users u on u.id = a.approved_by
        where m.conversation_id = $1 and m.seq > $2 and (m.is_external or a.approved_by <> $3) order by m.seq desc limit 1`,
      [id, seenSeq, actor.id],
    );
    if (rows[0]) {
      throw new ConflictException({ message: `${rows[0].name} acaba de responder. Revisa antes de enviar.`, code: 'collision' });
    }
  }

  /** Messenger admite menos cosas que WhatsApp, y con otros límites. */
  private async forMessenger(q: Queryable, actor: Actor, id: string, m: OutgoingMessage): Promise<StoredMessage> {
    if (m.type !== 'text' && m.type !== 'file' && m.type !== 'reaction') throw new BadRequestException('Messenger no admite este tipo de mensaje');
    if (m.type === 'text' && m.text.length > MESSENGER_MAX_TEXT) {
      throw new BadRequestException(`Messenger admite hasta ${MESSENGER_MAX_TEXT} caracteres por mensaje`);
    }
    if (m.type === 'file') {
      if (m.caption) throw new BadRequestException('En Messenger el texto va en un mensaje aparte');
      const { rows } = await q.query('select 1 from files where id = $1 and size > $2', [m.fileId, MESSENGER_MAX_BYTES]);
      if (rows.length) throw new BadRequestException('Messenger admite archivos de hasta 25 MB');
    }
    return this.prepare(q, actor, id, m);
  }

  /** Traduce lo que pide la pantalla a lo que se envía, comprobando cada referencia. */
  private async prepare(q: Queryable, actor: Actor, conversationId: string, m: OutgoingMessage): Promise<StoredMessage> {
    const externalId = async (messageId: string) => {
      const { rows } = await q.query<{ external_id: string | null }>('select external_id from messages where id = $1 and conversation_id = $2', [
        messageId,
        conversationId,
      ]);
      if (!rows[0]?.external_id) throw new BadRequestException('Ese mensaje no se puede citar ni reaccionar');
      return rows[0].external_id;
    };
    const quote = 'replyTo' in m && m.replyTo ? { replyTo: await externalId(m.replyTo) } : {};

    switch (m.type) {
      case 'text':
        return { type: 'text', text: m.text, ...quote };
      case 'reaction':
        return { type: 'reaction', messageId: m.messageId, target: await externalId(m.messageId), emoji: m.emoji };
      case 'location': {
        const { latitude, longitude, name, address } = m;
        return { type: 'location', latitude, longitude, ...(name ? { name, preview: name } : {}), ...(address ? { address } : {}), ...quote };
      }
      case 'products': {
        const { products } = await this.library.read();
        const chosen = m.retailerIds.map((r) => products.find((p) => p.catalogId === m.catalogId && p.retailerId === r));
        if (chosen.some((p) => !p)) throw new BadRequestException('Algún producto ya no está en el catálogo');
        return {
          type: 'products', catalogId: m.catalogId, retailerIds: m.retailerIds,
          ...(m.text ? { text: m.text } : {}),
          preview: chosen.map((p) => p!.name).join(', '),
        };
      }
      case 'template': {
        const { templates } = await this.library.read();
        const t = templates.find((x) => x.name === m.name && x.language === m.language);
        if (!t) throw new BadRequestException('Esa plantilla ya no está disponible');
        const fields = templateFields(t);
        if (fields.unsupported) throw new BadRequestException(fields.unsupported);
        if (m.header.length !== fields.header || m.body.length !== fields.body) throw new BadRequestException('Rellena todas las variables');
        return {
          type: 'template', name: m.name, language: m.language, category: t.category, header: m.header, body: m.body, preview: renderTemplate(t, m.header, m.body),
        };
      }
      case 'file': {
        const { rows } = await q.query<{ mime: string; name: string | null }>(
          `select mime, name from files where id = $1 and state = 'ready' and created_by = $2`,
          [m.fileId, actor.id],
        );
        if (!rows[0]) throw new BadRequestException('Archivo no encontrado');
        const { kind } = mediaKind(rows[0].mime);
        if (m.caption && (kind === 'audio' || kind === 'sticker')) throw new BadRequestException('Los audios y stickers no llevan texto');
        return { type: kind, fileId: m.fileId, mime: rows[0].mime, filename: rows[0].name, ...(m.caption ? { caption: m.caption } : {}), ...quote };
      }
    }
  }

  async stats(): Promise<ConversationStats> {
    const { rows } = await this.db.query<ConversationStats>(
      `with m as (select direction, status, pricing from messages where sent_at > now() - interval '7 days')
       select (select count(*) from conversations where unread_count > 0 and not is_archived) unread,
              (select count(*) from conversations where last_inbound_at > now() - interval '24 hours') "openWindows",
              (select count(*) from m where direction = 'in') "received7d",
              (select count(*) from m where direction = 'out' and status in ('sent', 'delivered', 'read')) "sent7d",
              (select count(*) from m where status = 'failed') "failed7d",
              (select count(*) from m where (pricing ->> 'billable')::boolean) "billable7d",
              (select count(*) from jobs_outbox where failed_at is not null) "failedJobs",
              (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'color', l.color, 'contacts',
                 (select count(*) from contact_labels x where x.label_id = l.id)) order by l.name), '[]') from labels l) "byLabel"`,
    );
    return rows[0]!;
  }

  private async find(q: Queryable, viewer: User, id: string): Promise<Conversation> {
    const { rows } = await q.query<Conversation>(`${SELECT} and c.id = $3`, [...viewerParams(viewer), id]);
    if (!rows[0]) throw new NotFoundException('Conversación no encontrada o asignada a otra persona');
    return rows[0];
  }

  private async lock(q: Queryable, viewer: User, id: string) {
    const { rows } = await q.query<{ contact_id: string; channel: Channel; assigned_to: string | null; unread_count: number; is_blocked: boolean }>(
      `select c.contact_id, c.channel, c.assigned_to, c.unread_count, k.is_blocked
         from conversations c join contacts k on k.id = c.contact_id and k.merged_into is null and k.erased_at is null
        where ${VISIBLE} and c.id = $3 for update of c`,
      [...viewerParams(viewer), id],
    );
    if (!rows[0]) throw new NotFoundException('Conversación no encontrada o asignada a otra persona');
    return rows[0];
  }
}

import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { MAX_RECIPIENTS, NAME_TOKEN, renderTemplate, templateFields, type MassSend, type MassSendInput, type SendPreview } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import type { StoredMessage } from '../conversations/outgoing.js';
import { businessCurrency, CURRENT_NAME } from '../crm/shared.js';
import { QUEUES } from '../jobs/queues.js';
import { LibraryService } from '../meta/library.service.js';
import { SettingsService } from '../settings/settings.service.js';

/** Con etiquetas, quien tenga alguna, en su ficha o en una unida a ella. Sin ninguna, todos. */
const AUDIENCE = `
  select k.id, ${CURRENT_NAME} "name",
         case when k.is_blocked then 'blocked'
              when not exists (select 1 from contact_identities i where i.contact_id = k.id and i.channel = 'whatsapp' and i.is_current) then 'no_address'
              when l.id is null then 'no_consent' when not l.granted then 'opted_out' end why
    from contacts k left join lateral latest_consent(k.id, 'whatsapp') l on true
   where k.merged_into is null and k.erased_at is null
     and (cardinality($1::uuid[]) = 0 or exists (select 1 from contact_labels x join contacts m on m.id = x.contact_id where coalesce(m.merged_into, m.id) = k.id and x.label_id = any($1)))`;

/** Envíos de WhatsApp a varias personas. Aquí se prepara la lista; una aprobación la cubre entera y el worker la reparte. */
@Injectable()
export class SendsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LibraryService) private readonly library: LibraryService,
    @Inject(SettingsService) private readonly settings: SettingsService,
  ) {}

  async preview(labelIds: string[], q: Queryable = this.db): Promise<SendPreview> {
    const { rows } = await q.query<SendPreview>(
      `with a as (${AUDIENCE}) select count(*) filter (where why is null) count, coalesce((select jsonb_agg("name") from (select "name" from a where why is null order by id limit 10) x), '[]') sample,
              jsonb_build_object('no_consent', count(*) filter (where why = 'no_consent'), 'opted_out', count(*) filter (where why = 'opted_out'),
                'blocked', count(*) filter (where why = 'blocked'), 'no_address', count(*) filter (where why = 'no_address')) excluded from a`,
      [labelIds],
    );
    return rows[0]!;
  }

  async list(): Promise<MassSend[]> {
    const { rows } = await this.db.query<MassSend>(
      `select s.id, s.name, s.message ->> 'preview' preview, s.state, s.paused_reason "pausedReason", s.office_hours "officeHours", s.created_at "createdAt",
              (select jsonb_build_object('total', count(*), 'pending', count(*) filter (where r.state = 'pending'), 'queued', count(*) filter (where r.state = 'queued'),
                        'sent', count(*) filter (where r.state = 'sent' and coalesce(m.status, 'sent') <> 'failed'), 'delivered', count(*) filter (where m.status in ('delivered', 'read')), 'read', count(*) filter (where m.status = 'read'),
                        'failed', count(*) filter (where r.state = 'failed' or m.status = 'failed'), 'unknown', count(*) filter (where r.state = 'unknown'), 'skipped', count(*) filter (where r.state = 'skipped'))
                 from message_campaign_recipients r left join messages m on m.proposal_id = r.proposal_id where r.campaign_id = s.id) counts,
              (select coalesce(jsonb_agg(jsonb_build_object('reason', reason, 'count', n) order by n desc), '[]')
                 from (select coalesce(m.error, r.reason) reason, count(*) n from message_campaign_recipients r left join messages m on m.proposal_id = r.proposal_id
                        where r.campaign_id = s.id and (r.state in ('failed', 'unknown', 'skipped') or m.status = 'failed') and coalesce(m.error, r.reason) is not null group by 1 order by 2 desc limit 10) x) problems
         from message_campaigns s order by s.created_at desc limit 50`,
    );
    return rows;
  }

  async propose(actor: Actor, v: MassSendInput): Promise<{ id: string }> {
    return this.db.tx(async (q) => {
      const template = (await this.library.read()).templates.find((t) => t.name === v.template.name && t.language === v.template.language);
      if (!template) throw new BadRequestException('Esa plantilla ya no está aprobada en Meta');
      // Un envío a varios siempre es promoción: así el permiso de cada persona se vuelve a mirar al salir.
      if (template.category !== 'MARKETING') throw new BadRequestException('Para enviar a varias personas, elige una plantilla de la categoría de promoción');
      const fields = templateFields(template);
      if (fields.unsupported || fields.header !== v.header.length || fields.body !== v.body.length) throw new BadRequestException('La plantilla no admite esos datos');
      const currency = await businessCurrency(q);
      const message: StoredMessage = {
        type: 'template', name: template.name, language: template.language, category: template.category, header: v.header, body: v.body, preview: renderTemplate(template, v.header, v.body),
      };
      const send = (await q.query<{ id: string }>('insert into message_campaigns (name, message, office_hours, created_by) values ($1, $2, $3, $4) returning id', [
        v.name, message, v.officeHours, actor.id,
      ])).rows[0]!.id;
      const excluded = (await this.preview(v.labelIds, q)).excluded;
      const { rowCount } = await q.query(
        `insert into message_campaign_recipients (campaign_id, contact_id) select $2, id from (${AUDIENCE}) a where why is null`,
        [v.labelIds, send],
      );
      const count = rowCount ?? 0;
      if (count !== v.expected) throw new ConflictException(`La lista ha cambiado: ahora son ${count}. Revísala y prepáralo de nuevo`);
      if (count > MAX_RECIPIENTS) throw new ConflictException(`Un envío llega como mucho a ${MAX_RECIPIENTS} personas`);
      const labels = (await q.query<{ name: string }>('select name from labels where id = any($1) order by name', [v.labelIds])).rows.map((l) => l.name);
      const { rows } = await q.query<{ id: string }>(
        `insert into action_proposals (kind, origin, summary, payload, max_spend_minor, currency, state, created_by, expires_at)
         select 'masivo.enviar', 'human', $2, $3::jsonb || jsonb_build_object('recipientsHash', recipients_hash($1)), $4, $5, 'pending', $6, now() + interval '3 days' returning id`,
        [
          send, `Envío «${v.name}» a ${count} ${count === 1 ? 'persona' : 'personas'}`,
          { sendId: send, name: v.name, message, count, excluded, labels, officeHours: v.officeHours, unitCostMinor: v.unitCostMinor, usesName: JSON.stringify(message).includes(NAME_TOKEN) },
          count * v.unitCostMinor, currency, actor.id,
        ],
      );
      const proposal = rows[0]!.id;
      await q.query(`update message_campaigns set state = 'proposed', proposal_id = $2, recipients_hash = recipients_hash(id) where id = $1`, [send, proposal]);
      await this.audit.record(q, actor, 'propuesta.creada', { entity: 'proposal', id: proposal }, { kind: 'masivo.enviar', count });
      return { id: proposal };
    });
  }

  /** Lo que aún no salió vuelve a la lista; lo que ya está saliendo termina. */
  async pause(actor: Actor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      const { rowCount } = await q.query(`update message_campaigns set state = 'paused', paused_reason = 'Lo pausó una persona' where id = $1 and state = 'sending'`, [id]);
      if (!rowCount) throw new ConflictException('Ese envío no está en marcha');
      await q.query(
        `update action_proposals p set state = 'cancelled' from message_campaign_recipients r where r.campaign_id = $1 and r.proposal_id = p.id and p.state = 'approved'`,
        [id],
      );
      await this.audit.record(q, actor, 'envio.pausado', { entity: 'message_campaign', id });
      return { ok: true };
    });
  }

  async resume(actor: Actor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      await this.settings.assertRunning(q);
      const { rowCount } = await q.query(`update message_campaigns set state = 'sending', paused_reason = null where id = $1 and state = 'paused'`, [id]);
      if (!rowCount) throw new ConflictException('Ese envío no está en pausa');
      await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.sends, id]);
      await this.audit.record(q, actor, 'envio.reanudado', { entity: 'message_campaign', id });
      return { ok: true };
    });
  }
}

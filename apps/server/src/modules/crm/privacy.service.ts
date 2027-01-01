import { Readable } from 'node:stream';
import { ConflictException, Inject, Injectable, PayloadTooLargeException } from '@nestjs/common';
import { Db } from '../../common/db.js';
import { AuditService } from '../audit/audit.service.js';
import { ContactsService } from '../conversations/contacts.service.js';
import type { PersonActor } from '../conversations/conversations.service.js';
import { lockIdentities } from '../conversations/identity.js';
import { StorageClient } from '../files/storage.client.js';
import { QUEUES } from '../jobs/queues.js';
import { zip } from './zip.js';

/** El formato ZIP usado llega a 4 GB. */
const MAX_EXPORT_BYTES = 3 * 1024 ** 3;

interface StoredFile {
  id: string;
  name: string | null;
  mime: string;
  size: number | null;
}

/** Los datos de una persona: entregárselos o borrarlos cuando lo pide. */
@Injectable()
export class PrivacyService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(StorageClient) private readonly storage: StorageClient,
  ) {}

  /** Todo lo que consta de la persona, con sus adjuntos. Incluye las fichas unidas a la suya. */
  async export(actor: PersonActor, id: string): Promise<Readable> {
    const { data, files } = await this.db.tx(async (q) => {
      await this.contacts.find(q, actor.user, id);
      const { rows } = await q.query<{ data: object; files: StoredFile[] }>(EXPORT, [id]);
      await this.audit.record(q, actor, 'contacto.exportado', { entity: 'contact', id });
      return rows[0]!;
    });
    if (files.reduce((sum, f) => sum + (f.size ?? 0), 0) > MAX_EXPORT_BYTES) {
      throw new PayloadTooLargeException('Los adjuntos de esta persona ocupan demasiado para un solo archivo');
    }
    const storage = this.storage;
    async function* content() {
      yield { name: 'datos.json', data: Buffer.from(JSON.stringify(data, null, 2)) };
      for (const f of files) yield { name: `adjuntos/${pathOf(f)}`, data: Buffer.from(await (await storage.get(f.id)).arrayBuffer()) };
    }
    return Readable.from(zip(content()));
  }

  /** No tiene vuelta atrás. Lo hace la base de datos de una vez; los adjuntos los elimina después el worker. */
  async erase(actor: PersonActor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      await lockIdentities(q);
      await this.contacts.find(q, actor.user, id);
      const { rows } = await q.query<{ file: string }>('select erase_contact($1) file', [id]).catch((e: Error & { code?: string }) => {
        if (e.code === 'NX001') throw new ConflictException('Hay un envío a esta persona sin terminar o de resultado dudoso. Resuélvelo antes en Aprobaciones');
        throw e;
      });
      for (const { file } of rows) await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.erasures, file]);
      await this.audit.record(q, actor, 'contacto.borrado', { entity: 'contact', id }, { files: rows.length });
      return { ok: true };
    });
  }
}

const pathOf = (f: StoredFile) => {
  const name = (f.name ?? '').replace(/[^\p{L}\p{N} ._-]/gu, '_').replace(/^\.+/, '').slice(-100);
  return `${f.id}${name ? `-${name}` : `.${f.mime.split(';')[0]!.split('/')[1]?.replace(/[^a-z0-9]/g, '') ?? 'bin'}`}`;
};

const EXPORT = `
  with p as (select * from contacts where id = $1 or merged_into = $1),
       v as (select c.* from conversations c join p on p.id = c.contact_id),
       o as (select x.* from opportunities x join p on p.id = x.contact_id),
       f as (select distinct f.id, f.name, f.mime, f.size, f.state from files f join messages m on m.file_id = f.id join v on v.id = m.conversation_id)
  select jsonb_build_object(
    'generado', now(),
    'fichas', (select jsonb_agg(jsonb_build_object('nombre', name, 'nombre_en_su_perfil', profile_name, 'notas', notes, 'bloqueado', is_blocked, 'desde', created_at)) from p),
    'identificadores', (select jsonb_agg(jsonb_build_object('canal', i.channel, 'tipo', case i.kind when 'phone' then 'telefono' else 'usuario' end,
                          'valor', i.value, 'vigente', i.is_current)) from contact_identities i join p on p.id = i.contact_id),
    'etiquetas', (select jsonb_agg(distinct l.name) from contact_labels x join labels l on l.id = x.label_id join p on p.id = x.contact_id),
    'permisos', (select jsonb_agg(jsonb_build_object('canal', x.channel, 'permiso', x.granted, 'origen', x.source, 'detalle', x.evidence, 'fecha', x.at) order by x.id)
                   from consents x join p on p.id = x.contact_id),
    'anuncios_desde_los_que_escribio', (select jsonb_agg(jsonb_build_object('canal', t.channel, 'anuncio', coalesce(t.ad_title, t.ad_external_id), 'clic', t.click_id, 'fecha', t.occurred_at) order by t.occurred_at)
                   from attribution_touches t join p on p.id = t.contact_id),
    'envios_a_varios', (select jsonb_agg(jsonb_build_object('envio', s.name, 'fecha', r.updated_at, 'estado', r.state, 'motivo', r.reason) order by r.updated_at)
                   from message_campaign_recipients r join message_campaigns s on s.id = r.campaign_id join p on p.id = r.contact_id),
    'mensajes', (select jsonb_agg(jsonb_build_object('fecha', m.sent_at, 'canal', v.channel, 'de', case m.direction when 'in' then 'la persona' else 'el negocio' end,
                   'tipo', m.type, 'texto', m.body, 'detalle', case when m.direction = 'in' then m.payload end, 'reaccion', m.customer_reaction, 'adjunto', m.file_id)
                   order by m.sent_at, m.seq) from messages m join v on v.id = m.conversation_id),
    'adjuntos', (select jsonb_agg(jsonb_build_object('id', f.id, 'nombre', f.name, 'tipo', f.mime, 'incluido', f.state = 'ready')) from f),
    'oportunidades', (select jsonb_agg(jsonb_build_object('titulo', o.title, 'estado', o.state, 'valor_minimo', o.value_minor, 'moneda', o.currency,
                        'origen', o.source, 'notas', o.notes, 'motivo_perdida', o.lost_reason, 'fecha', o.created_at)) from o),
    'tareas', (select jsonb_agg(jsonb_build_object('titulo', t.title, 'para', t.due_at, 'hecha', t.done_at)) from tasks t
                where t.contact_id in (select id from p) or t.opportunity_id in (select id from o)),
    'analisis_automaticos', (select jsonb_agg(jsonb_build_object('fecha', r.finished_at, 'resultado', r.result) order by r.created_at)
                               from ai_runs r join v on v.id = r.conversation_id where r.result is not null),
    'ventas', (select jsonb_agg(jsonb_build_object('fecha', s.sold_at, 'importe_minimo', s.total_minor, 'moneda', s.currency, 'anulada', s.cancelled_at,
                 'productos', (select jsonb_agg(jsonb_build_object('nombre', i.name, 'cantidad', i.quantity, 'precio_minimo', i.unit_price_minor))
                                 from sale_items i where i.sale_id = s.id))) from sales s join p on p.id = s.contact_id)
  ) data,
  (select coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name, 'mime', f.mime, 'size', f.size)), '[]') from f where f.state = 'ready') files`;

import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Contact, Label, User } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { CONTACT_JSON, like, PHONE_JOIN, viewerParams, VISIBLE } from './access.js';
import type { PersonActor } from './conversations.service.js';

const FROM = `from contacts k left join conversations c on c.contact_id = k.id and c.channel = 'whatsapp' ${PHONE_JOIN}
  where k.merged_into is null and ${VISIBLE}`;

export interface ContactChange {
  name?: string | null | undefined;
  notes?: string | null | undefined;
  isBlocked?: boolean | undefined;
}

@Injectable()
export class ContactsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(viewer: User, search: string, labelId?: string): Promise<Contact[]> {
    const { rows } = await this.db.query<{ contact: Contact }>(
      `select ${CONTACT_JSON} contact ${FROM}
          and ($3 = '' or concat_ws(' ', k.name, k.profile_name, i.phone, k.notes) ilike $4)
          and ($5::uuid is null or exists (select 1 from contact_labels x where x.contact_id = k.id and x.label_id = $5))
        order by lower(coalesce(k.name, k.profile_name, i.phone)) limit 500`,
      [...viewerParams(viewer), search, like(search), labelId ?? null],
    );
    return rows.map((r) => r.contact);
  }

  async update(actor: PersonActor, id: string, change: ContactChange): Promise<Contact> {
    return this.db.tx(async (q) => {
      await this.find(q, actor.user, id);
      const has = (key: keyof ContactChange) => change[key] !== undefined;
      await q.query(
        `update contacts set name = case when $2 then nullif($3, '') else name end,
                notes = case when $4 then nullif($5, '') else notes end, is_blocked = coalesce($6, is_blocked) where id = $1`,
        [id, has('name'), change.name ?? null, has('notes'), change.notes ?? null, change.isBlocked ?? null],
      );
      const action = change.isBlocked === undefined ? 'modificado' : change.isBlocked ? 'bloqueado' : 'desbloqueado';
      await this.audit.record(q, actor, `contacto.${action}`, { entity: 'contact', id }, { fields: Object.keys(change) });
      return this.find(q, actor.user, id);
    });
  }

  async setLabels(actor: PersonActor, id: string, labelIds: string[]): Promise<Contact> {
    return this.db.tx(async (q) => {
      await this.find(q, actor.user, id);
      await q.query('delete from contact_labels where contact_id = $1', [id]);
      await q.query('insert into contact_labels select $1, l.id from labels l where l.id = any($2)', [id, labelIds]);
      // Avisa a las pantallas abiertas: las etiquetas viven en otra tabla.
      await q.query('update contacts set is_blocked = is_blocked where id = $1', [id]);
      return this.find(q, actor.user, id);
    });
  }

  async labels(): Promise<Label[]> {
    return (await this.db.query<Label>('select id, name, color from labels order by name')).rows;
  }

  /** Sin `id`, la crea. */
  async saveLabel(actor: Actor, label: Omit<Label, 'id'>, id?: string): Promise<Label> {
    return this.db.tx(async (q) => {
      const { rows } = await q
        .query<Label>(
          id
            ? 'update labels set name = $1, color = $2 where id = $3 returning id, name, color'
            : 'insert into labels (name, color) values ($1, $2) returning id, name, color',
          id ? [label.name, label.color, id] : [label.name, label.color],
        )
        .catch((e: Error & { code?: string }) => {
          if (e.code === '23505') throw new ConflictException('Ya hay una etiqueta con ese nombre');
          throw e;
        });
      if (!rows[0]) throw new NotFoundException('Etiqueta no encontrada');
      await this.audit.record(q, actor, id ? 'etiqueta.modificada' : 'etiqueta.creada', { entity: 'label', id: rows[0].id }, { ...label });
      return rows[0];
    });
  }

  async deleteLabel(actor: Actor, id: string): Promise<{ ok: true }> {
    return this.db.tx(async (q) => {
      const { rows } = await q.query<{ name: string }>('delete from labels where id = $1 returning name', [id]);
      if (!rows[0]) throw new BadRequestException('Etiqueta no encontrada');
      await this.audit.record(q, actor, 'etiqueta.borrada', { entity: 'label', id }, { name: rows[0].name });
      return { ok: true };
    });
  }

  private async find(q: Queryable, viewer: User, id: string): Promise<Contact> {
    const { rows } = await q.query<{ contact: Contact }>(`select ${CONTACT_JSON} contact ${FROM} and k.id = $3`, [...viewerParams(viewer), id]);
    if (!rows[0]) throw new NotFoundException('Contacto no encontrado o asignado a otra persona');
    return rows[0].contact;
  }
}

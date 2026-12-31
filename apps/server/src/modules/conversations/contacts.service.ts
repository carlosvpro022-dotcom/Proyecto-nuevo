import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Contact, Label, User } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { CONTACT_JSON, like, PHONE_JOIN, viewerParams, VISIBLE } from './access.js';
import type { PersonActor } from './conversations.service.js';
import { lockIdentities, merge } from './identity.js';

const FROM = `from contacts k ${PHONE_JOIN}
  where k.merged_into is null and k.erased_at is null and (
    exists (select 1 from conversations c where c.contact_id = k.id and ${VISIBLE})
    or not exists (select 1 from conversations where contact_id = k.id))`;

export interface ContactChange {
  name?: string | null | undefined;
  notes?: string | null | undefined;
  isBlocked?: boolean | undefined;
}

interface Snapshot {
  name: string | null;
  profile_name: string | null;
  notes: string | null;
  is_blocked: boolean;
  labels: string[];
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

  /**
   * Une la ficha `from` a `into`: la misma persona vista en otro canal. Se anota
   * cómo estaba la que queda para poder separarlas después.
   */
  async merge(actor: PersonActor, into: string, from: string): Promise<Contact> {
    if (into === from) throw new BadRequestException('Elige otra ficha');
    return this.db.tx(async (q) => {
      await lockIdentities(q);
      const target = await this.ownChannels(q, actor.user, into);
      const source = await this.ownChannels(q, actor.user, from);
      if (source.some((c) => target.includes(c))) {
        throw new ConflictException('Las dos fichas ya tienen conversación en el mismo canal: son personas distintas para Meta');
      }
      const before = await this.snapshot(q, into);
      await merge(q, from, into);
      const { rows } = await q.query<{ id: string }>(
        `insert into contact_merges (from_contact, into_contact, channels, before, after, merged_by) values ($1, $2, $3, $4, $5, $6) returning id`,
        [from, into, source, before, await this.snapshot(q, into), actor.id],
      );
      await this.audit.record(q, actor, 'contacto.unido', { entity: 'contact', id: into }, { from, merge: rows[0]!.id });
      return this.find(q, actor.user, into);
    });
  }

  /** Separa la última unión. Lo que alguien cambió después de unir se queda como está. */
  async unmerge(actor: PersonActor, id: string): Promise<Contact> {
    return this.db.tx(async (q) => {
      await lockIdentities(q);
      await this.ownChannels(q, actor.user, id);
      const { rows } = await q.query<{ id: string; from_contact: string; channels: string[]; before: Snapshot; after: Snapshot; merged_at: Date }>(
        `select id, from_contact, channels, before, after, merged_at from contact_merges
          where into_contact = $1 and undone_at is null order by merged_at desc limit 1 for update`,
        [id],
      );
      const m = rows[0];
      if (!m) throw new NotFoundException('Esta ficha no está unida a ninguna otra');
      const now = await this.snapshot(q, id);
      const keep = <K extends keyof Snapshot>(key: K): Snapshot[K] => (now[key] === m.after[key] ? m.before[key] : now[key]);
      // Un bloqueo puesto después de unir vale para las dos fichas.
      const blockedSince = now.is_blocked && !m.after.is_blocked;
      await q.query('update contacts set merged_into = null, is_blocked = is_blocked or $2 where id = $1', [m.from_contact, blockedSince]);
      await q.query('update contact_identities set contact_id = $2 where contact_id = $1 and channel = any($3)', [id, m.from_contact, m.channels]);
      await q.query('update conversations set contact_id = $2 where contact_id = $1 and channel = any($3)', [id, m.from_contact, m.channels]);
      // Lo que nació en su conversación mientras estaban unidas se va con ella, y también una baja o un permiso.
      await q.query(
        `update opportunities set contact_id = $2 where contact_id = $1 and conversation_id in (select id from conversations where contact_id = $2)`,
        [id, m.from_contact],
      );
      for (const table of ['tasks', 'sales']) {
        await q.query(
          `update ${table} t set contact_id = $2 from opportunities o where o.id = t.opportunity_id and o.contact_id = $2 and t.contact_id = $1`,
          [id, m.from_contact],
        );
      }
      await q.query(
        `insert into consents (contact_id, channel, granted, source, evidence, recorded_by, at)
         select $2, channel, granted, source, evidence, recorded_by, at from consents
          where contact_id = $1 and channel = any($3) and at > $4 order by id`,
        [id, m.from_contact, m.channels, m.merged_at],
      );
      await q.query('delete from contact_labels where contact_id = $1 and label_id = any($2)', [
        id,
        m.after.labels.filter((l) => !m.before.labels.includes(l)),
      ]);
      await q.query('update contacts set name = $2, profile_name = $3, notes = $4, is_blocked = $5 where id = $1', [
        id, keep('name'), keep('profile_name'), keep('notes'), keep('is_blocked'),
      ]);
      await q.query('update contact_merges set undone_at = now(), undone_by = $2 where id = $1', [m.id, actor.id]);
      await this.audit.record(q, actor, 'contacto.separado', { entity: 'contact', id }, { from: m.from_contact, merge: m.id });
      return this.find(q, actor.user, id);
    });
  }

  /** Canales de la ficha. Quien no ve todas sus conversaciones no puede unirla ni separarla. */
  private async ownChannels(q: Queryable, viewer: User, id: string): Promise<string[]> {
    await this.find(q, viewer, id);
    const { rows } = await q.query<{ channel: string; visible: boolean }>(
      `select c.channel, ${VISIBLE} visible from conversations c where c.contact_id = $3`,
      [...viewerParams(viewer), id],
    );
    if (rows.some((r) => !r.visible)) throw new ForbiddenException('Otra persona lleva una de las conversaciones de este contacto');
    return rows.map((r) => r.channel);
  }

  private async snapshot(q: Queryable, id: string): Promise<Snapshot> {
    const { rows } = await q.query<Snapshot>(
      `select name, profile_name, notes, is_blocked, array(select label_id::text from contact_labels where contact_id = $1 order by 1) labels
         from contacts where id = $1 for update`,
      [id],
    );
    return rows[0]!;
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

  async find(q: Queryable, viewer: User, id: string): Promise<Contact> {
    const { rows } = await q.query<{ contact: Contact }>(`select ${CONTACT_JSON} contact ${FROM} and k.id = $3`, [...viewerParams(viewer), id]);
    if (!rows[0]) throw new NotFoundException('Contacto no encontrado o asignado a otra persona');
    return rows[0].contact;
  }
}

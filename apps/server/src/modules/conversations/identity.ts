import type { Channel } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';

/** Cómo identifica un canal a una persona. Solo WhatsApp da teléfono, y puede faltar. */
export interface Identity {
  phone?: string | undefined;
  userId?: string | undefined;
}

/** Contactos e identidades se crean y se unen de uno en uno. */
export async function lockIdentities(q: Queryable): Promise<void> {
  await q.query(`select pg_advisory_xact_lock(hashtext('nexus:identidades'))`);
}

const owner = async (q: Queryable, channel: Channel, kind: string, value: string | undefined) =>
  value
    ? (
        await q.query<{ contact_id: string }>(
          `select contact_id from contact_identities where channel = $1 and kind = $2 and value = $3`,
          [channel, kind, value],
        )
      ).rows[0]?.contact_id
    : undefined;

async function attach(q: Queryable, contactId: string, channel: Channel, kind: string, value: string | undefined): Promise<void> {
  if (!value) return;
  await q.query(
    `update contact_identities set is_current = false
      where contact_id = $1 and channel = $2 and kind = $3 and value <> $4 and is_current`,
    [contactId, channel, kind, value],
  );
  await q.query(
    `insert into contact_identities (contact_id, channel, kind, value) values ($1, $2, $3, $4)
     on conflict (channel, kind, value) do update set contact_id = $1, is_current = true`,
    [contactId, channel, kind, value],
  );
}

/**
 * Encuentra o crea el contacto. Manda el identificador de usuario: un teléfono
 * puede acabar en manos de otra persona, y su historial no debe pasar con él.
 */
export async function resolveContact(q: Queryable, channel: Channel, id: Identity, profileName?: string): Promise<string> {
  const byUser = await owner(q, channel, 'user_id', id.userId);
  let byPhone = await owner(q, channel, 'phone', id.phone);
  if (byPhone && id.userId && byPhone !== byUser) {
    const { rows } = await q.query(
      `select 1 from contact_identities where contact_id = $1 and channel = $2 and kind = 'user_id' and is_current`,
      [byPhone, channel],
    );
    if (rows.length) byPhone = undefined;
    else if (byUser) await merge(q, byUser, byPhone);
  }
  const known = byPhone ?? byUser;
  const contactId = known ?? (await q.query<{ id: string }>('insert into contacts default values returning id')).rows[0]!.id;
  await attach(q, contactId, channel, 'user_id', id.userId);
  await attach(q, contactId, channel, 'phone', id.phone);
  if (profileName) {
    await q.query('update contacts set profile_name = $2 where id = $1 and profile_name is distinct from $2', [
      contactId,
      profileName.slice(0, 200),
    ]);
  }
  return contactId;
}

/** En WhatsApp, quien cambia de número cambia también de identificador, pero es la misma persona. */
export async function changeIdentity(q: Queryable, before: Identity, after: Identity): Promise<string> {
  const contactId = (await owner(q, 'whatsapp', 'user_id', before.userId)) ?? (await owner(q, 'whatsapp', 'phone', before.phone));
  if (!contactId) return resolveContact(q, 'whatsapp', after);
  const other = await owner(q, 'whatsapp', 'user_id', after.userId);
  if (other && other !== contactId) await merge(q, other, contactId);
  // El número antiguo deja de servir aunque no se conozca el nuevo.
  await q.query(`update contact_identities set is_current = false where contact_id = $1 and channel = 'whatsapp'`, [contactId]);
  await attach(q, contactId, 'whatsapp', 'user_id', after.userId);
  await attach(q, contactId, 'whatsapp', 'phone', after.phone);
  return contactId;
}

export async function openConversation(q: Queryable, contactId: string, channel: Channel): Promise<string> {
  const { rows } = await q.query<{ id: string }>(
    `insert into conversations (contact_id, channel) values ($1, $2)
     on conflict (contact_id, channel) do update set channel = excluded.channel returning id`,
    [contactId, channel],
  );
  return rows[0]!.id;
}

/**
 * Une dos fichas de la misma persona. La absorbida se conserva con sus datos y
 * señalada. Si las dos tienen conversación en un canal, se juntan los mensajes.
 */
export async function merge(q: Queryable, from: string, into: string): Promise<void> {
  const { rows } = await q.query<{ source: string; target: string }>(
    `select s.id source, t.id target from conversations s
       join conversations t on t.contact_id = $2 and t.channel = s.channel where s.contact_id = $1`,
    [from, into],
  );
  for (const { source, target } of rows) await joinConversations(q, source, target);
  await q.query('update conversations set contact_id = $2 where contact_id = $1 and id <> all($3)', [from, into, rows.map((r) => r.source)]);
  await q.query('insert into contact_labels select $2, label_id from contact_labels where contact_id = $1 on conflict do nothing', [
    from,
    into,
  ]);
  await q.query(
    `update contacts t
        set name = coalesce(t.name, s.name), profile_name = coalesce(t.profile_name, s.profile_name),
            notes = left(concat_ws(E'\\n', t.notes, s.notes), 4000), is_blocked = t.is_blocked or s.is_blocked
       from contacts s where t.id = $2 and s.id = $1`,
    [from, into],
  );
  await q.query('update contact_identities set contact_id = $2 where contact_id = $1', [from, into]);
  // Lo que ya estaba unido a la absorbida pasa a depender de la que queda, y se podrá separar de ella.
  await q.query('update contact_merges set into_contact = $2 where into_contact = $1 and undone_at is null', [from, into]);
  await q.query('update contacts set merged_into = $2 where id = $1 or merged_into = $1', [from, into]);
}

async function joinConversations(q: Queryable, source: string, target: string): Promise<void> {
  await q.query(`update action_proposals set state = 'cancelled' where conversation_id = $1 and state = 'pending'`, [source]);
  await q.query('update messages set conversation_id = $2 where conversation_id = $1', [source, target]);
  await q.query(
    `update conversations t
        set last_message_at = greatest(t.last_message_at, s.last_message_at),
            last_inbound_at = greatest(t.last_inbound_at, s.last_inbound_at),
            unread_count = t.unread_count + s.unread_count,
            assigned_to = coalesce(t.assigned_to, s.assigned_to)
       from conversations s where t.id = $2 and s.id = $1`,
    [source, target],
  );
  await q.query('update conversations set unread_count = 0, is_archived = true where id = $1', [source]);
}

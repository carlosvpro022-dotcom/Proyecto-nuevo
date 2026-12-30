import type { Queryable } from '../../common/db.js';

/** Cómo identifica WhatsApp a una persona. Puede faltar el teléfono. */
export interface Identity {
  phone?: string | undefined;
  userId?: string | undefined;
}

/** Contactos e identidades se crean y se unen de uno en uno. */
export async function lockIdentities(q: Queryable): Promise<void> {
  await q.query(`select pg_advisory_xact_lock(hashtext('nexus:identidades'))`);
}

const owner = async (q: Queryable, kind: string, value: string | undefined) =>
  value
    ? (
        await q.query<{ contact_id: string }>(
          `select contact_id from contact_identities where channel = 'whatsapp' and kind = $1 and value = $2`,
          [kind, value],
        )
      ).rows[0]?.contact_id
    : undefined;

async function attach(q: Queryable, contactId: string, kind: string, value: string | undefined): Promise<void> {
  if (!value) return;
  await q.query(
    `update contact_identities set is_current = false
      where contact_id = $1 and channel = 'whatsapp' and kind = $2 and value <> $3 and is_current`,
    [contactId, kind, value],
  );
  await q.query(
    `insert into contact_identities (contact_id, channel, kind, value) values ($1, 'whatsapp', $2, $3)
     on conflict (channel, kind, value) do update set contact_id = $1, is_current = true`,
    [contactId, kind, value],
  );
}

/**
 * Encuentra o crea el contacto. Manda el identificador de usuario: un teléfono
 * puede acabar en manos de otra persona, y su historial no debe pasar con él.
 */
export async function resolveContact(q: Queryable, id: Identity, profileName?: string): Promise<string> {
  const byUser = await owner(q, 'user_id', id.userId);
  let byPhone = await owner(q, 'phone', id.phone);
  if (byPhone && id.userId && byPhone !== byUser) {
    const { rows } = await q.query(
      `select 1 from contact_identities where contact_id = $1 and channel = 'whatsapp' and kind = 'user_id' and is_current`,
      [byPhone],
    );
    if (rows.length) byPhone = undefined;
    else if (byUser) await merge(q, byUser, byPhone);
  }
  const known = byPhone ?? byUser;
  const contactId = known ?? (await q.query<{ id: string }>('insert into contacts default values returning id')).rows[0]!.id;
  await attach(q, contactId, 'user_id', id.userId);
  await attach(q, contactId, 'phone', id.phone);
  if (profileName) {
    await q.query('update contacts set profile_name = $2 where id = $1 and profile_name is distinct from $2', [
      contactId,
      profileName.slice(0, 200),
    ]);
  }
  return contactId;
}

/** Quien cambia de número cambia también de identificador, pero es la misma persona. */
export async function changeIdentity(q: Queryable, before: Identity, after: Identity): Promise<string> {
  const contactId = (await owner(q, 'user_id', before.userId)) ?? (await owner(q, 'phone', before.phone));
  if (!contactId) return resolveContact(q, after);
  const other = await owner(q, 'user_id', after.userId);
  if (other && other !== contactId) await merge(q, other, contactId);
  // El número antiguo deja de servir aunque no se conozca el nuevo.
  await q.query(`update contact_identities set is_current = false where contact_id = $1 and channel = 'whatsapp'`, [contactId]);
  await attach(q, contactId, 'user_id', after.userId);
  await attach(q, contactId, 'phone', after.phone);
  return contactId;
}

export async function openConversation(q: Queryable, contactId: string): Promise<string> {
  const { rows } = await q.query<{ id: string }>(
    `insert into conversations (contact_id, channel) values ($1, 'whatsapp')
     on conflict (contact_id, channel) do update set channel = excluded.channel returning id`,
    [contactId],
  );
  return rows[0]!.id;
}

/** Une dos fichas de la misma persona. La absorbida se conserva, vacía y señalada. */
async function merge(q: Queryable, from: string, into: string): Promise<void> {
  const source = await openConversation(q, from);
  const target = await openConversation(q, into);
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
  await q.query('update contacts set merged_into = $2 where id = $1', [from, into]);
}

import type { User } from '@nexus/contracts';

/** Un asesor ve sus conversaciones y las que no tienen responsable. Usa $1 y $2. */
export const VISIBLE = '($1::boolean or c.assigned_to is null or c.assigned_to = $2::uuid)';
export const viewerParams = (v: User): [boolean, string] => [v.role !== 'asesor', v.id];

export const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/** Ficha del contacto `k`, con `c` como su conversación. */
export const CONTACT_JSON = `jsonb_build_object(
  'id', k.id,
  'name', coalesce(k.name, k.profile_name, '+' || i.phone, 'Sin nombre'),
  'customName', k.name, 'profileName', k.profile_name, 'phone', i.phone, 'notes', k.notes, 'isBlocked', k.is_blocked,
  'conversationId', c.id,
  'labels', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'color', l.color) order by l.name), '[]')
               from contact_labels cl join labels l on l.id = cl.label_id where cl.contact_id = k.id))`;
export const PHONE_JOIN = `left join lateral (select value phone from contact_identities
  where contact_id = k.id and channel = 'whatsapp' and kind = 'phone' and is_current limit 1) i on true`;

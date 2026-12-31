import type { User } from '@nexus/contracts';

/** Un asesor ve sus conversaciones y las que no tienen responsable. Usa $1 y $2. */
export const VISIBLE = '($1::boolean or c.assigned_to is null or c.assigned_to = $2::uuid)';
export const viewerParams = (v: User): [boolean, string] => [v.role !== 'asesor', v.id];

export const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/** Ficha del contacto `k`. Usa también $1 y $2: solo enseña las conversaciones que puede ver quien pregunta. */
export const CONTACT_JSON = `jsonb_build_object(
  'id', k.id,
  'name', coalesce(k.name, k.profile_name, '+' || i.phone, 'Sin nombre'),
  'customName', k.name, 'profileName', k.profile_name, 'phone', i.phone, 'notes', k.notes, 'isBlocked', k.is_blocked,
  'conversations', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'channel', c.channel) order by c.last_message_at desc nulls last), '[]')
                      from conversations c where c.contact_id = k.id and ${VISIBLE}),
  'merge', (select jsonb_build_object('id', g.id, 'name', coalesce(s.name, s.profile_name, 'Sin nombre'), 'at', g.merged_at)
              from contact_merges g join contacts s on s.id = g.from_contact
             where g.into_contact = k.id and g.undone_at is null order by g.merged_at desc limit 1),
  'consents', (select coalesce(jsonb_agg(jsonb_build_object('channel', x.channel, 'granted', x.granted, 'source', x.source, 'evidence', x.evidence, 'at', x.at)), '[]')
                 from (select distinct on (y.channel) y.* from consents y join contacts s on s.id = y.contact_id
                        where s.id = k.id or s.merged_into = k.id order by y.channel, y.id desc) x),
  'labels', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'color', l.color) order by l.name), '[]')
               from contact_labels cl join labels l on l.id = cl.label_id where cl.contact_id = k.id))`;
export const PHONE_JOIN = `left join lateral (select value phone from contact_identities
  where contact_id = k.id and channel = 'whatsapp' and kind = 'phone' and is_current limit 1) i on true`;

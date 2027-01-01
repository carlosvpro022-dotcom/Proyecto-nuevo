import type { Channel } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';

export interface Touch {
  contactId: string;
  channel: Channel;
  /** El mensaje o aviso que lo trajo: repetirlo no suma. */
  ref: string;
  adId: string | undefined;
  title?: string | undefined;
  clickId?: string | undefined;
  at: Date;
}

/** Anota desde qué anuncio escribió. Sin identificador del anuncio no se anota nada: no se adivina un origen. */
export async function recordTouch(q: Queryable, t: Touch): Promise<void> {
  if (!t.adId || !/^\d{1,30}$/.test(t.adId)) return;
  await q.query(
    `insert into attribution_touches (contact_id, channel, message_ref, ad_external_id, ad_title, click_id, occurred_at) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (message_ref) do nothing`,
    [t.contactId, t.channel, t.ref, t.adId, t.title?.slice(0, 200) ?? null, t.clickId?.slice(0, 500) ?? null, t.at],
  );
}

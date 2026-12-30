import type { Queryable } from '../../common/db.js';
import type { MediaKind } from '@nexus/contracts';

/** Lo que se aprueba y se envía. Se guarda en la propuesta y no cambia después. */
export type StoredMessage =
  | { type: 'text'; text: string; replyTo?: string }
  | { type: MediaKind; fileId: string; mime: string; filename: string | null; caption?: string; replyTo?: string }
  | { type: 'template'; name: string; language: string; header: string[]; body: string[]; preview: string }
  | { type: 'location'; latitude: number; longitude: number; name?: string; address?: string; preview?: string; replyTo?: string }
  | { type: 'products'; catalogId: string; retailerIds: string[]; text?: string; preview?: string }
  | { type: 'reaction'; messageId: string; target: string; emoji: string };

export interface Address {
  phone?: string;
  userId?: string;
}
export interface WhatsAppPayload {
  conversationId: string;
  to: Address;
  message: StoredMessage;
}

/** Con teléfono, WhatsApp admite todo; sin él se usa el identificador de usuario. */
export async function addressOf(q: Queryable, contactId: string): Promise<Address | null> {
  const { rows } = await q.query<{ kind: string; value: string }>(
    `select kind, value from contact_identities where contact_id = $1 and channel = 'whatsapp' and is_current`,
    [contactId],
  );
  const phone = rows.find((r) => r.kind === 'phone')?.value;
  if (phone) return { phone };
  const userId = rows.find((r) => r.kind === 'user_id')?.value;
  return userId ? { userId } : null;
}

export const OBSTACLES: Record<string, { message: string; code: string }> = {
  blocked: { message: 'El contacto está bloqueado', code: 'blocked' },
  window: { message: 'Han pasado más de 24 h desde su último mensaje: solo se puede enviar una plantilla', code: 'window_closed' },
};

export async function obstacleTo(q: Queryable, conversationId: string, message: unknown) {
  const { rows } = await q.query<{ obstacle: string | null }>('select outgoing_obstacle($1, $2) obstacle', [conversationId, message]);
  const found = rows[0]?.obstacle;
  return found ? OBSTACLES[found]! : null;
}

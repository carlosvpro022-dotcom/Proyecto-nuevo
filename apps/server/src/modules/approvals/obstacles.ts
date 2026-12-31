import type { Proposal } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';

export interface Obstacle {
  message: string;
  code: string;
}
const OBSTACLES: Record<string, Obstacle> = {
  blocked: { message: 'El contacto está bloqueado', code: 'blocked' },
  erased: { message: 'Los datos de esta persona se borraron', code: 'erased' },
  no_consent: { message: 'Es una plantilla comercial y no consta su permiso. Si lo dio, anótalo en su ficha', code: 'no_consent' },
  opted_out: { message: 'Se dio de baja de las promociones: no se le puede enviar una plantilla comercial', code: 'opted_out' },
  window_whatsapp: { message: 'Han pasado más de 24 h desde su último mensaje: solo se puede enviar una plantilla', code: 'window_closed' },
  window_messenger: { message: 'Ha pasado el plazo de Messenger para escribirle. Podrás hacerlo cuando vuelva a escribir', code: 'window_closed' },
  gone: { message: 'La publicación o el comentario ya no existe en Facebook', code: 'gone' },
  changed: { message: 'El texto cambió en Facebook después de preparar esto. Revísalo y prepáralo de nuevo', code: 'changed' },
  approver: { message: 'Quien lo aprobó ya no puede aprobar publicaciones', code: 'approver' },
  early: { message: 'Aún no es la hora programada', code: 'early' },
};
const found = (rows: Array<{ obstacle: string | null }>) => (rows[0]?.obstacle ? OBSTACLES[rows[0].obstacle]! : null);

export const isMessage = (kind: string) => kind === 'whatsapp.mensaje' || kind === 'messenger.mensaje';

export async function obstacleTo(q: Queryable, conversationId: string, message: unknown, origin: string): Promise<Obstacle | null> {
  return found((await q.query<{ obstacle: string | null }>('select outgoing_obstacle($1, $2, $3) obstacle', [conversationId, message, origin])).rows);
}

/** Por qué no puede salir ahora una propuesta, o null. La base de datos lo repite al ejecutar. */
export async function obstacleOf(q: Queryable, p: Pick<Proposal, 'id' | 'kind' | 'origin' | 'payload'>): Promise<Obstacle | null> {
  if (isMessage(p.kind)) return obstacleTo(q, p.payload['conversationId'] as string, p.payload['message'], p.origin);
  if (p.kind.startsWith('pagina.')) {
    return found((await q.query<{ obstacle: string | null }>('select page_obstacle($1) obstacle', [p.id])).rows);
  }
  return null;
}

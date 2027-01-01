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
  ad_approver: { message: 'Quien lo aprobó ya no es propietario', code: 'approver' },
  ad_account: { message: 'La cuenta publicitaria no está conectada o Meta no la deja publicar', code: 'ad_account' },
  ad_state: { message: 'La campaña ya no está en el estado que pide esta operación', code: 'ad_state' },
  ad_incomplete: { message: 'Meta no creó todas las piezas de la campaña. Revísala en el administrador de anuncios', code: 'ad_state' },
  ad_changed: { message: 'La campaña cambió en Meta o aquí después de preparar esto. Revisa las diferencias', code: 'changed' },
  ad_spent: { message: 'El presupuesto tiene que quedar al menos un 10 % por encima de lo ya gastado', code: 'ad_spent' },
  ad_late: { message: 'A la campaña le quedan menos de 24 horas', code: 'ad_late' },
  ad_currency: { message: 'Los topes, la campaña y la cuenta publicitaria no están en la misma moneda', code: 'ad_cap' },
  no_cap: { message: 'El propietario aún no ha fijado los topes de gasto en publicidad', code: 'ad_cap' },
  cap_campaign: { message: 'Supera el tope por campaña', code: 'ad_cap' },
  cap_daily: { message: 'Con lo que ya está en marcha, supera el tope diario', code: 'ad_cap' },
  cap_monthly: { message: 'Con lo que ya está en marcha, supera el tope mensual', code: 'ad_cap' },
  mass_approver: { message: 'Quien lo aprobó ya no puede aprobar envíos', code: 'approver' },
  mass_state: { message: 'El envío o su lista de destinatarios ya no son los que se prepararon', code: 'changed' },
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
  if (p.kind.startsWith('anuncio.')) {
    // Otra campaña podría estar contándose a la vez contra los mismos topes.
    await q.query(`select 1 from spend_limits where scope = 'anuncios' for update`);
    return found((await q.query<{ obstacle: string | null }>('select ad_obstacle($1) obstacle', [p.id])).rows);
  }
  if (p.kind === 'masivo.enviar') return found((await q.query<{ obstacle: string | null }>('select mass_obstacle($1) obstacle', [p.id])).rows);
  return null;
}

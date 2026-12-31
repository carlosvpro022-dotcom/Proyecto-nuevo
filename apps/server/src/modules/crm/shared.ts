import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Queryable } from '../../common/db.js';

/** Contacto actual `k` de una fila: si su ficha se unió a otra, la que quedó. No se cambia la fila, así separarlas es exacto. */
export const CURRENT = (alias: string) =>
  `join contacts k0 on k0.id = ${alias}.contact_id join contacts k on k.id = coalesce(k0.merged_into, k0.id)`;
export const CURRENT_NAME = `coalesce(k.name, k.profile_name, (select '+' || value from contact_identities
  where contact_id = k.id and kind = 'phone' and is_current limit 1), 'Sin nombre')`;

export async function businessCurrency(q: Queryable): Promise<string> {
  const { rows } = await q.query<{ currency: string | null }>('select currency from business_profile');
  if (!rows[0]?.currency) throw new ConflictException('Falta la moneda del negocio: la indica el propietario en Configuración');
  return rows[0].currency;
}

export async function assertActive(q: Queryable, userId: string): Promise<void> {
  const { rowCount } = await q.query(`select 1 from users where id = $1 and status = 'active'`, [userId]);
  if (!rowCount) throw new BadRequestException('Esa persona no está activa');
}

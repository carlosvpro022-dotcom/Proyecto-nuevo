import { Injectable } from '@nestjs/common';
import type { AuditEntry } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';

export interface Actor {
  id: string;
  ip?: string | undefined;
}

@Injectable()
export class AuditService {
  /**
   * Recibe la transacción en curso: si el registro falla, la acción tampoco
   * ocurre. `detail` no debe llevar contenido de mensajes ni secretos.
   */
  async record(
    q: Queryable,
    actor: Actor | 'system',
    action: string,
    target: { entity: string; id: string } | null = null,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    const person = actor === 'system' ? null : actor;
    await q.query(
      `insert into audit_log (actor_type, actor_id, action, entity, entity_id, detail, ip)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [person ? 'user' : 'system', person?.id ?? null, action, target?.entity ?? null, target?.id ?? null, detail, person?.ip ?? null],
    );
  }

  async list(q: Queryable, before?: number): Promise<AuditEntry[]> {
    const { rows } = await q.query<AuditEntry>(
      `select l.id, l.at, l.actor_type "actorType", u.name "actorName", l.action, l.entity,
              l.entity_id "entityId", l.detail, l.ip
         from audit_log l left join users u on u.id = l.actor_id
        where $1::bigint is null or l.id < $1
        order by l.id desc limit 50`,
      [before ?? null],
    );
    return rows;
  }
}

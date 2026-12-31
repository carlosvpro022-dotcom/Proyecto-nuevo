import { Inject, Injectable } from '@nestjs/common';
import type { Channel, Consent } from '@nexus/contracts';
import type { Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';

interface Change {
  contactId: string;
  channel: Channel;
  granted: boolean;
  source: Consent['source'];
  evidence?: string | undefined;
  /** Cuándo lo decidió el cliente, si lo dice Meta. */
  at?: Date;
}

/** Permiso para recibir promociones, por canal. Sin permiso anotado no sale nada comercial. */
@Injectable()
export class ConsentsService {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  /** Una baja retira en el acto lo comercial que esperaba salir. La base de datos lo repite al ejecutar. */
  async record(q: Queryable, actor: Actor | 'system', c: Change): Promise<void> {
    // Primero las propuestas y luego el contacto: el mismo orden que al ejecutar.
    if (!c.granted) {
      await q.query(
        `update action_proposals p set state = 'cancelled', cancel_reason = 'El cliente se dio de baja'
           from conversations v
          where v.id = p.conversation_id and v.contact_id = $1 and v.channel = $2
            and p.state in ('pending', 'approved') and is_commercial(p.payload -> 'message')`,
        [c.contactId, c.channel],
      );
    }
    await q.query('select 1 from contacts where id = $1 for update', [c.contactId]);
    const { rows } = await q.query<{ granted: boolean | null; at: Date | null }>('select granted, at from latest_consent($1, $2)', [c.contactId, c.channel]);
    const last = rows[0];
    // Los avisos pueden llegar tarde o repetidos: no deshacen algo posterior.
    if (c.at && last?.at && (last.at > c.at || last.granted === c.granted)) return;
    await q.query(
      `insert into consents (contact_id, channel, granted, source, evidence, recorded_by, at) values ($1, $2, $3, $4, $5, $6, coalesce($7, clock_timestamp()))`,
      [c.contactId, c.channel, c.granted, c.source, c.evidence || null, actor === 'system' ? null : actor.id, c.at ?? null],
    );
    // Avisa a las pantallas abiertas.
    await q.query('update contacts set is_blocked = is_blocked where id = $1', [c.contactId]);
    await this.audit.record(q, actor, c.granted ? 'permiso.anotado' : 'permiso.baja', { entity: 'contact', id: c.contactId }, {
      channel: c.channel,
      source: c.source,
    });
  }
}

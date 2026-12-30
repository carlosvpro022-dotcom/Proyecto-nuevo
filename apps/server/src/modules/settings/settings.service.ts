import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type { BusinessProfile, EmergencyStop, MessengerSettings } from '@nexus/contracts';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';

const PROFILE = `name, country, currency, time_zone "timeZone"`;
const STOP = `emergency_stop active, reason, changed_at "changedAt"`;

@Injectable()
export class SettingsService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async profile(): Promise<BusinessProfile> {
    return (await this.db.query<BusinessProfile>(`select ${PROFILE} from business_profile`)).rows[0]!;
  }

  async updateProfile(actor: Actor, p: BusinessProfile): Promise<BusinessProfile> {
    return this.db.tx(async (q) => {
      const { rows } = await q.query<BusinessProfile>(
        `update business_profile set name = $1, country = $2, currency = $3, time_zone = $4, updated_at = now()
         returning ${PROFILE}`,
        [p.name, p.country, p.currency, p.timeZone],
      );
      await this.audit.record(q, actor, 'negocio.modificado', null, { ...p });
      return rows[0]!;
    });
  }

  async messenger(): Promise<MessengerSettings> {
    return (await this.db.query<MessengerSettings>('select messenger_human_agent "humanAgent" from system_flags')).rows[0]!;
  }

  async updateMessenger(actor: Actor, v: MessengerSettings): Promise<MessengerSettings> {
    return this.db.tx(async (q) => {
      await q.query('update system_flags set messenger_human_agent = $1', [v.humanAgent]);
      await this.audit.record(q, actor, 'messenger.modificado', null, { ...v });
      return v;
    });
  }

  async emergencyStop(): Promise<EmergencyStop> {
    return (await this.db.query<EmergencyStop>(`select ${STOP} from system_flags`)).rows[0]!;
  }

  /**
   * Al activarla se cancela todo lo aprobado y no ejecutado: reanudar no debe
   * soltar de golpe salidas que alguien quiso frenar. Cuando esto termina, no
   * puede empezar ninguna salida nueva.
   */
  async setEmergencyStop(actor: Actor, active: boolean, reason: string): Promise<EmergencyStop & { cancelled: number }> {
    return this.db.tx(async (q) => {
      const { rows } = await q.query<EmergencyStop>(
        `update system_flags set emergency_stop = $1, reason = $2, changed_by = $3, changed_at = now() returning ${STOP}`,
        [active, reason, actor.id],
      );
      const cancelled = active
        ? (await q.query<{ id: string }>(`update action_proposals set state = 'cancelled' where state = 'approved' returning id`)).rows
        : [];
      await this.audit.record(q, actor, active ? 'parada.activada' : 'parada.levantada', null, {
        reason,
        cancelled: cancelled.map((r) => r.id),
      });
      return { ...rows[0]!, cancelled: cancelled.length };
    });
  }

  /**
   * Bloqueo compartido hasta el fin de la transacción. Se toma siempre antes
   * que el de la propuesta, igual que en la parada, para no interbloquearse.
   */
  async isRunning(q: Queryable): Promise<boolean> {
    const { rows } = await q.query<{ stopped: boolean }>('select emergency_stop stopped from system_flags for share');
    return rows[0]?.stopped === false;
  }

  async assertRunning(q: Queryable): Promise<void> {
    if (!(await this.isRunning(q))) throw new ConflictException('La parada de emergencia está activa');
  }
}

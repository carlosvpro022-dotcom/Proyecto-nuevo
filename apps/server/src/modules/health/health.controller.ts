import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { Db } from '../../common/db.js';
import { REDIS } from '../../common/redis.js';
import { AlertsService } from '../alerts/alerts.service.js';
import { Public } from '../auth/access.js';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(AlertsService) private readonly alerts: AlertsService,
  ) {}

  @Get()
  @Public()
  async check() {
    const results = await Promise.allSettled([this.db.query('select 1'), this.redis.ping()]);
    if (results.some((r) => r.status === 'rejected')) throw new ServiceUnavailableException('No disponible');
    return { ok: true };
  }

  /**
   * Para un vigilante externo: una plataforma caída no puede avisar de sí
   * misma. Falla también si el worker se paró o hay algo crítico sin atender.
   * No dice qué: eso está en el panel.
   */
  @Get('vigilancia')
  @Public()
  async watch() {
    await this.check();
    if ((await this.alerts.list()).some((a) => a.level === 'critical')) throw new ServiceUnavailableException('Hay algo que revisar');
    return { ok: true };
  }
}

import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { Db } from '../../common/db.js';
import { REDIS } from '../../common/redis.js';
import { Public } from '../auth/access.js';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get()
  @Public()
  async check() {
    const results = await Promise.allSettled([this.db.query('select 1'), this.redis.ping()]);
    if (results.some((r) => r.status === 'rejected')) throw new ServiceUnavailableException('No disponible');
    return { ok: true };
  }
}

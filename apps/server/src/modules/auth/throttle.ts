import { createHash } from 'node:crypto';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS } from '../../common/redis.js';

const WINDOW_SECONDS = 15 * 60;

/** Frena el probar contraseñas y códigos. Cuenta intentos por persona y por origen. */
@Injectable()
export class Throttle {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async hit(scope: string, limits: Array<[key: string, max: number]>): Promise<void> {
    for (const [value, max] of limits) {
      const key = `freno:${scope}:${createHash('sha256').update(value).digest('hex')}`;
      const n = await this.redis.incr(key);
      if (n === 1) await this.redis.expire(key, WINDOW_SECONDS);
      if (n > max) throw new HttpException('Demasiados intentos. Espera 15 minutos.', 429);
    }
  }
}

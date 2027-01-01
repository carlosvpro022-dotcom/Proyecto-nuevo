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
      // A la vez: si se cortara entre una cosa y otra, el bloqueo no caducaría nunca.
      const done = await this.redis.multi().incr(key).expire(key, WINDOW_SECONDS, 'NX').exec();
      if (Number(done?.[0]?.[1]) > max) throw new HttpException('Demasiados intentos. Espera 15 minutos.', 429);
    }
  }
}

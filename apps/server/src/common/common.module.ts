import { Global, Module } from '@nestjs/common';
import { Redis } from 'ioredis';
import { AuditService } from '../modules/audit/audit.service.js';
import { CONFIG, loadConfig, type Config } from './config.js';
import { Db } from './db.js';
import { REDIS, RedisCloser } from './redis.js';

@Global()
@Module({
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    {
      provide: REDIS,
      inject: [CONFIG],
      useFactory: (c: Config) => {
        // Falla pronto: si Redis cae, el acceso responde con error y no se queda colgado.
        const redis = new Redis(c.REDIS_URL, { maxRetriesPerRequest: 1, commandTimeout: 2_000 });
        redis.on('error', (e) => console.error('[redis]', e.message));
        return redis;
      },
    },
    RedisCloser,
    Db,
    AuditService,
  ],
  exports: [CONFIG, REDIS, Db, AuditService],
})
export class CommonModule {}

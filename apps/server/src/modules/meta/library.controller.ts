import { randomUUID } from 'node:crypto';
import { Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { ROLES } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { Roles } from '../auth/access.js';
import { QUEUES } from '../jobs/queues.js';
import { LibraryService } from './library.service.js';

@Controller('whatsapp')
export class LibraryController {
  constructor(
    @Inject(LibraryService) private readonly library: LibraryService,
    @Inject(Db) private readonly db: Db,
  ) {}

  /** Plantillas, catálogo y estado de la conexión, según la última copia. */
  @Get()
  @Roles(...ROLES)
  read() {
    return this.library.read();
  }

  /** Pide al worker que vuelva a leer Meta. */
  @Post('sync')
  @Roles(...ROLES)
  @HttpCode(202)
  async sync() {
    await this.db.query(
      `insert into jobs_outbox (queue, ref_id)
       select $1, $2 where not exists (
         select 1 from jobs_outbox where queue = $1 and created_at > now() - interval '30 seconds')`,
      [QUEUES.library, randomUUID()],
    );
    return { ok: true };
  }
}

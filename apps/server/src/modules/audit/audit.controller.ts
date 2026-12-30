import { Controller, Get, Inject, ParseIntPipe, Query } from '@nestjs/common';
import { Db } from '../../common/db.js';
import { Roles } from '../auth/access.js';
import { AuditService } from './audit.service.js';

@Controller('audit')
export class AuditController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get()
  @Roles('propietario')
  list(@Query('before', new ParseIntPipe({ optional: true })) before?: number) {
    return this.audit.list(this.db, before);
  }
}

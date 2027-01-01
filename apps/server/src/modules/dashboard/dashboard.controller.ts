import { Controller, Get, Inject, Query } from '@nestjs/common';
import { resultsQuery, ROLES } from '@nexus/contracts';
import type { z } from 'zod';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { DashboardService } from './dashboard.service.js';

type Range = z.infer<typeof resultsQuery>;

@Controller('dashboard')
export class DashboardController {
  constructor(@Inject(DashboardService) private readonly dashboard: DashboardService) {}

  @Get()
  @Roles(...ROLES)
  read(@Session() s: CurrentSession, @Query(new ZodPipe(resultsQuery)) { from, to }: Range) {
    return this.dashboard.read(s.user, from, to);
  }

  @Get('responses')
  @Roles(...ROLES)
  responses(@Session() s: CurrentSession, @Query(new ZodPipe(resultsQuery)) { from, to }: Range) {
    return this.dashboard.responses(s.user, from, to);
  }
}

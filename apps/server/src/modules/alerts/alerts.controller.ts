import { Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { AlertsService } from './alerts.service.js';

@Controller('alerts')
export class AlertsController {
  constructor(@Inject(AlertsService) private readonly alerts: AlertsService) {}

  @Get()
  @Roles('propietario', 'marketing')
  list() {
    return this.alerts.list();
  }

  @Post('retry')
  @Roles('propietario')
  @HttpCode(200)
  retry(@Session() s: CurrentSession) {
    return this.alerts.retry({ id: s.user.id, ip: s.ip });
  }
}

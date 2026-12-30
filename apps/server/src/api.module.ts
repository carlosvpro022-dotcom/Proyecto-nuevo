import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { CommonModule } from './common/common.module.js';
import { ProposalsController } from './modules/approvals/proposals.controller.js';
import { ProposalsService } from './modules/approvals/proposals.service.js';
import { AuditController } from './modules/audit/audit.controller.js';
import { AuthClient } from './modules/auth/auth.client.js';
import { AuthController } from './modules/auth/auth.controller.js';
import { AuthGuard } from './modules/auth/auth.guard.js';
import { AuthService } from './modules/auth/auth.service.js';
import { Throttle } from './modules/auth/throttle.js';
import { HealthController } from './modules/health/health.controller.js';
import { SettingsController } from './modules/settings/settings.controller.js';
import { SettingsService } from './modules/settings/settings.service.js';
import { UsersController } from './modules/users/users.controller.js';
import { UsersRepository } from './modules/users/users.repository.js';
import { UsersService } from './modules/users/users.service.js';

/** Atiende a las personas. No contiene la puerta de salida: no puede enviar nada. */
@Module({
  imports: [CommonModule],
  controllers: [AuthController, UsersController, ProposalsController, SettingsController, AuditController, HealthController],
  providers: [
    AuthClient,
    AuthService,
    Throttle,
    UsersRepository,
    UsersService,
    ProposalsService,
    SettingsService,
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class ApiModule {}

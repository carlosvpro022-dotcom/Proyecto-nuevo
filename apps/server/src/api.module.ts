import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { CommonModule } from './common/common.module.js';
import { loadWebhookConfig, WEBHOOK_CONFIG } from './common/config.js';
import { AiController } from './modules/ai/ai.controller.js';
import { AiService } from './modules/ai/ai.service.js';
import { ProposalsController } from './modules/approvals/proposals.controller.js';
import { ProposalsService } from './modules/approvals/proposals.service.js';
import { AlertsController } from './modules/alerts/alerts.controller.js';
import { AlertsService } from './modules/alerts/alerts.service.js';
import { AuditController } from './modules/audit/audit.controller.js';
import { AuthClient } from './modules/auth/auth.client.js';
import { AuthController } from './modules/auth/auth.controller.js';
import { AuthGuard } from './modules/auth/auth.guard.js';
import { AuthService } from './modules/auth/auth.service.js';
import { Throttle } from './modules/auth/throttle.js';
import { ContactsController } from './modules/conversations/contacts.controller.js';
import { ContactsService } from './modules/conversations/contacts.service.js';
import { ConversationsController } from './modules/conversations/conversations.controller.js';
import { ConversationsService } from './modules/conversations/conversations.service.js';
import { EventsController, EventsService } from './modules/conversations/events.js';
import { RulesController } from './modules/conversations/rules.controller.js';
import { ConsentsService } from './modules/crm/consents.service.js';
import { CrmController, PersonalDataController } from './modules/crm/crm.controller.js';
import { ImportService } from './modules/crm/import.service.js';
import { OpportunitiesService } from './modules/crm/opportunities.service.js';
import { PrivacyService } from './modules/crm/privacy.service.js';
import { SalesService } from './modules/crm/sales.service.js';
import { TasksService } from './modules/crm/tasks.service.js';
import { DashboardController } from './modules/dashboard/dashboard.controller.js';
import { DashboardService } from './modules/dashboard/dashboard.service.js';
import { FilesController } from './modules/files/files.controller.js';
import { StorageClient } from './modules/files/storage.client.js';
import { HealthController } from './modules/health/health.controller.js';
import { CampaignsService } from './modules/marketing/campaigns.service.js';
import { MarketingController } from './modules/marketing/marketing.controller.js';
import { PlansService } from './modules/marketing/plans.service.js';
import { ResultsService } from './modules/marketing/results.service.js';
import { SendsService } from './modules/marketing/sends.service.js';
import { LibraryController } from './modules/meta/library.controller.js';
import { LibraryService } from './modules/meta/library.service.js';
import { WebhookController } from './modules/meta/webhook.controller.js';
import { PageController } from './modules/page/page.controller.js';
import { PageService } from './modules/page/page.service.js';
import { SettingsController } from './modules/settings/settings.controller.js';
import { SettingsService } from './modules/settings/settings.service.js';
import { UsersController } from './modules/users/users.controller.js';
import { UsersRepository } from './modules/users/users.repository.js';
import { UsersService } from './modules/users/users.service.js';

/** Atiende a las personas. No contiene la puerta de salida: no puede enviar nada. */
@Module({
  imports: [CommonModule],
  controllers: [
    AuthController, UsersController, ProposalsController, SettingsController, AuditController, HealthController,
    WebhookController, ConversationsController, ContactsController, RulesController, FilesController, LibraryController, EventsController,
    PageController, CrmController, PersonalDataController, AiController, MarketingController, DashboardController, AlertsController,
  ],
  providers: [
    AiService,
    AlertsService,
    DashboardService,
    AuthClient,
    AuthService,
    Throttle,
    UsersRepository,
    UsersService,
    ProposalsService,
    SettingsService,
    ConversationsService,
    ContactsService,
    EventsService,
    StorageClient,
    LibraryService,
    PageService,
    PlansService,
    CampaignsService,
    ResultsService,
    SendsService,
    ConsentsService,
    ImportService,
    OpportunitiesService,
    PrivacyService,
    SalesService,
    TasksService,
    { provide: WEBHOOK_CONFIG, useFactory: () => loadWebhookConfig() },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class ApiModule {}

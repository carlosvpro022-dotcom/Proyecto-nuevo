import { Module } from '@nestjs/common';
import { CommonModule } from './common/common.module.js';
import { AI_CONFIG, loadAiConfig, loadMetaConfig, META_CONFIG } from './common/config.js';
import { AiRunner } from './modules/ai/ai.runner.js';
import { ClaudeClient } from './modules/ai/claude.client.js';
import { ExecutionService } from './modules/approvals/execution.service.js';
import { InboundService } from './modules/conversations/inbound.service.js';
import { InboxService } from './modules/conversations/inbox.service.js';
import { FacebookInbound } from './modules/conversations/facebook.inbound.js';
import { ConsentsService } from './modules/crm/consents.service.js';
import { EraseService } from './modules/files/erase.service.js';
import { DownloadService } from './modules/files/download.service.js';
import { StorageClient } from './modules/files/storage.client.js';
import { JobsRunner } from './modules/jobs/jobs.runner.js';
import { GraphReader } from './modules/meta/graph.reader.js';
import { CredentialsCheck } from './modules/meta/credentials.check.js';
import { LibrarySync } from './modules/meta/library.sync.js';
import { ProfileService } from './modules/meta/profile.service.js';
import { ChannelGateway } from './modules/outbound/channel.gateway.js';
import { OutboundGateway } from './modules/outbound/outbound.gateway.js';
import { FacebookGateway } from './modules/outbound/facebook.gateway.js';
import { GraphWriter } from './modules/outbound/graph.writer.js';
import { WhatsAppGateway } from './modules/outbound/whatsapp.gateway.js';
import { AdsGateway } from './modules/outbound/ads.gateway.js';
import { MarketingAssistant } from './modules/ai/marketing.assistant.js';
import { AdsSync } from './modules/marketing/ads.sync.js';
import { LookupsRunner } from './modules/marketing/lookups.runner.js';
import { SendsRunner } from './modules/marketing/sends.runner.js';
import { PageSync } from './modules/page/page.sync.js';

/** Ejecuta lo aprobado y procesa lo recibido. No atiende peticiones. Es quien tiene las credenciales de Meta y de Anthropic. */
@Module({
  imports: [CommonModule],
  providers: [
    { provide: META_CONFIG, useFactory: () => loadMetaConfig() },
    { provide: AI_CONFIG, useFactory: () => loadAiConfig() },
    ClaudeClient,
    MarketingAssistant,
    AiRunner,
    ExecutionService,
    InboundService,
    InboxService,
    FacebookInbound,
    DownloadService,
    EraseService,
    ConsentsService,
    StorageClient,
    GraphReader,
    LibrarySync,
    CredentialsCheck,
    PageSync,
    AdsSync,
    LookupsRunner,
    SendsRunner,
    ProfileService,
    JobsRunner,
    GraphWriter,
    WhatsAppGateway,
    FacebookGateway,
    AdsGateway,
    { provide: OutboundGateway, useClass: ChannelGateway },
  ],
})
export class WorkerModule {}

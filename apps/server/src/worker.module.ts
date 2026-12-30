import { Module } from '@nestjs/common';
import { CommonModule } from './common/common.module.js';
import { loadMetaConfig, META_CONFIG } from './common/config.js';
import { ExecutionService } from './modules/approvals/execution.service.js';
import { InboundService } from './modules/conversations/inbound.service.js';
import { DownloadService } from './modules/files/download.service.js';
import { StorageClient } from './modules/files/storage.client.js';
import { JobsRunner } from './modules/jobs/jobs.runner.js';
import { GraphReader } from './modules/meta/graph.reader.js';
import { LibrarySync } from './modules/meta/library.sync.js';
import { ChannelGateway } from './modules/outbound/channel.gateway.js';
import { OutboundGateway } from './modules/outbound/outbound.gateway.js';
import { WhatsAppGateway } from './modules/outbound/whatsapp.gateway.js';

/** Ejecuta lo aprobado y procesa lo recibido. No atiende peticiones. Es quien tiene la credencial de Meta. */
@Module({
  imports: [CommonModule],
  providers: [
    { provide: META_CONFIG, useFactory: () => loadMetaConfig() },
    ExecutionService,
    InboundService,
    DownloadService,
    StorageClient,
    GraphReader,
    LibrarySync,
    JobsRunner,
    WhatsAppGateway,
    { provide: OutboundGateway, useClass: ChannelGateway },
  ],
})
export class WorkerModule {}

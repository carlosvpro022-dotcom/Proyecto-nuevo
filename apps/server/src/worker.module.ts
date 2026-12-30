import { Module } from '@nestjs/common';
import { CommonModule } from './common/common.module.js';
import { ExecutionService } from './modules/approvals/execution.service.js';
import { JobsRunner } from './modules/jobs/jobs.runner.js';
import { OutboundGateway, SimulatedGateway } from './modules/outbound/outbound.gateway.js';

/** Ejecuta lo aprobado. No atiende peticiones. */
@Module({
  imports: [CommonModule],
  providers: [ExecutionService, JobsRunner, { provide: OutboundGateway, useClass: SimulatedGateway }],
})
export class WorkerModule {}

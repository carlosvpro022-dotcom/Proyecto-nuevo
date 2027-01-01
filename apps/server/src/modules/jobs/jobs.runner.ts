import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { CONFIG, type Config } from '../../common/config.js';
import { Db } from '../../common/db.js';
import { AiRunner } from '../ai/ai.runner.js';
import { ExecutionService } from '../approvals/execution.service.js';
import { InboundService } from '../conversations/inbound.service.js';
import { DownloadService } from '../files/download.service.js';
import { EraseService } from '../files/erase.service.js';
import { CredentialsCheck } from '../meta/credentials.check.js';
import { LibrarySync } from '../meta/library.sync.js';
import { ProfileService } from '../meta/profile.service.js';
import { AdsSync } from '../marketing/ads.sync.js';
import { LookupsRunner } from '../marketing/lookups.runner.js';
import { SendsRunner } from '../marketing/sends.runner.js';
import { PageSync } from '../page/page.sync.js';
import { QUEUES, type QueueName } from './queues.js';

const RELAY_EVERY_MS = 250;
const SWEEP_EVERY_MS = 15_000;
const PULSE_EVERY_MS = 15_000;
const LIBRARY_EVERY_MS = 10 * 60_000;
const PURGE_EVERY_MS = 24 * 3_600_000;
/** Espera antes de volver a encolar lo que no terminó. Se duplica en cada vuelta, hasta una hora. */
const REDISPATCH_SECONDS = 30;
/** Unas 15 horas. Después queda señalado como fallido para que lo vea una persona. */
const MAX_DISPATCHES = 20;

interface Handler {
  concurrency: number;
  run: (refId: string) => Promise<void>;
  giveUp?: (refId: string) => Promise<void>;
}

/**
 * La lista de trabajos vive en PostgreSQL (`jobs_outbox`); Redis solo los
 * reparte. Si Redis se vacía, el relevo los vuelve a encolar. Repetir un
 * trabajo es inofensivo: cada uno comprueba si ya está hecho.
 */
@Injectable()
export class JobsRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly connection: ConnectionOptions;
  private readonly handlers: Record<QueueName, Handler>;
  private readonly queues = new Map<string, Queue>();
  private readonly workers: Worker[] = [];
  private readonly loops: Array<() => Promise<void>> = [];

  constructor(
    @Inject(CONFIG) config: Config,
    @Inject(Db) private readonly db: Db,
    @Inject(ExecutionService) private readonly executions: ExecutionService,
    @Inject(InboundService) inbound: InboundService,
    @Inject(DownloadService) downloads: DownloadService,
    @Inject(EraseService) erasures: EraseService,
    @Inject(LibrarySync) private readonly library: LibrarySync,
    @Inject(PageSync) private readonly page: PageSync,
    @Inject(ProfileService) profiles: ProfileService,
    @Inject(AiRunner) ai: AiRunner,
    @Inject(AdsSync) private readonly ads: AdsSync,
    @Inject(LookupsRunner) lookups: LookupsRunner,
    @Inject(SendsRunner) sends: SendsRunner,
    @Inject(CredentialsCheck) private readonly credentials: CredentialsCheck,
  ) {
    this.connection = { url: config.REDIS_URL, maxRetriesPerRequest: null };
    this.handlers = {
      [QUEUES.executions]: { concurrency: 5, run: (id) => executions.run(id) },
      // De uno en uno: conserva el orden de llegada.
      [QUEUES.webhooks]: { concurrency: 1, run: (id) => inbound.process(id) },
      [QUEUES.files]: { concurrency: 2, run: (id) => downloads.run(id), giveUp: (id) => downloads.giveUp(id) },
      [QUEUES.erasures]: { concurrency: 1, run: (id) => erasures.run(id) },
      [QUEUES.profiles]: { concurrency: 2, run: (id) => profiles.run(id) },
      [QUEUES.library]: { concurrency: 1, run: () => this.readMeta() },
      [QUEUES.sends]: { concurrency: 1, run: (id) => sends.run(id) },
      [QUEUES.lookups]: { concurrency: 2, run: (id) => lookups.run(id) },
      [QUEUES.ai]: { concurrency: 2, run: (id) => ai.run(id), giveUp: (id) => ai.giveUp(id) },
    };
  }

  onApplicationBootstrap() {
    for (const [name, handler] of Object.entries(this.handlers)) {
      const queue = new Queue(name, { connection: this.connection });
      queue.on('error', (e) => console.error('[cola]', e.message));
      this.queues.set(name, queue);
      const worker = new Worker<{ refId: string }>(
        name,
        async (job) => {
          await handler.run(job.data.refId);
          await this.db.query('update jobs_outbox set done_at = now() where id = $1', [job.id]);
        },
        { connection: this.connection, concurrency: handler.concurrency },
      );
      worker.on('error', (e) => console.error(`[${name}]`, e.message));
      worker.on('failed', (job, e) => console.error(`[${name}] trabajo fallido`, job?.id, e.message));
      this.workers.push(worker);
    }
    this.loops.push(
      loop('pulso', PULSE_EVERY_MS, () => this.pulse()),
      loop('relevo', RELAY_EVERY_MS, () => this.relay()),
      loop('barrido', SWEEP_EVERY_MS, () => this.executions.sweep()),
      loop('biblioteca', LIBRARY_EVERY_MS, () => this.readMeta()),
      loop('limpieza', PURGE_EVERY_MS, () => this.purge()),
    );
  }

  private async readMeta(): Promise<void> {
    await this.library.run();
    await this.page.run();
    await this.ads.run();
    await this.credentials.run();
  }

  /** Señal de vida. Si deja de llegar, la API avisa de que el worker se paró. */
  private async pulse(): Promise<void> {
    await this.db.query(`insert into system_marks (name) values ('worker') on conflict (name) do update set at = now()`);
  }

  async relay(): Promise<void> {
    const { rows } = await this.db.query<{ id: string; queue: string; ref_id: string; attempts: number }>(
      `select id, queue, ref_id, attempts from jobs_outbox
        where done_at is null and failed_at is null and run_at <= now()
          and (dispatched_at is null or dispatched_at < now() - make_interval(secs => least(3600, $1 * 2 ^ (attempts - 1))))
        order by created_at limit 100`,
      [REDISPATCH_SECONDS],
    );
    for (const job of rows) {
      if (job.attempts >= MAX_DISPATCHES) {
        await this.handlers[job.queue as QueueName]?.giveUp?.(job.ref_id);
        await this.db.query('update jobs_outbox set failed_at = now() where id = $1', [job.id]);
        console.error(`[${job.queue}] se abandona el trabajo`, job.id);
        continue;
      }
      // Con el mismo jobId, BullMQ ignora lo que ya tiene en cola.
      await this.queues.get(job.queue)?.add('trabajo', { refId: job.ref_id }, {
        jobId: job.id,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: true,
        removeOnFail: true,
      });
      await this.db.query('update jobs_outbox set dispatched_at = now(), attempts = attempts + 1 where id = $1', [job.id]);
    }
  }

  /** El aviso original solo sirve para diagnosticar: se vacía al mes. */
  private async purge(): Promise<void> {
    await this.db.query(
      `update webhook_events set body = null
        where body is not null and processed_at is not null and received_at < now() - interval '30 days'`,
    );
  }

  async onApplicationShutdown() {
    await Promise.all(this.loops.map((stop) => stop()));
    await Promise.all(this.workers.map((w) => w.close()));
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }
}

/** Repite sin solaparse; un fallo se anota y no detiene el bucle. */
function loop(name: string, everyMs: number, work: () => Promise<void>): () => Promise<void> {
  let stopped = false;
  let wake = () => {};
  const done = (async () => {
    while (!stopped) {
      await work().catch((e: Error) => console.error(`[${name}]`, e.message));
      if (stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, everyMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  })();
  return () => {
    stopped = true;
    wake();
    return done;
  };
}

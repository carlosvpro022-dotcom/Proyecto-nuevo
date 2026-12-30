import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { CONFIG, type Config } from '../../common/config.js';
import { Db } from '../../common/db.js';
import { ExecutionService } from '../approvals/execution.service.js';
import { EXECUTION_QUEUE } from '../approvals/proposals.service.js';

const RELAY_EVERY_MS = 1_000;
const SWEEP_EVERY_MS = 15_000;
/** Un trabajo sin terminar se vuelve a encolar pasado este tiempo. */
const REDISPATCH_SECONDS = 30;

/**
 * La lista de trabajos vive en PostgreSQL (`jobs_outbox`); Redis solo los
 * reparte. Si Redis se vacía, el relevo los vuelve a encolar. Repetir un
 * trabajo es inofensivo: la ejecución solo puede reclamarse una vez.
 */
@Injectable()
export class JobsRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly connection: ConnectionOptions;
  private queue?: Queue;
  private worker?: Worker;
  private readonly loops: Array<() => Promise<void>> = [];

  constructor(
    @Inject(CONFIG) config: Config,
    @Inject(Db) private readonly db: Db,
    @Inject(ExecutionService) private readonly executions: ExecutionService,
  ) {
    this.connection = { url: config.REDIS_URL, maxRetriesPerRequest: null };
  }

  onApplicationBootstrap() {
    this.queue = new Queue(EXECUTION_QUEUE, { connection: this.connection });
    this.queue.on('error', (e) => console.error('[cola]', e.message));
    this.worker = new Worker<{ refId: string }>(
      EXECUTION_QUEUE,
      async (job) => {
        await this.executions.run(job.data.refId);
        await this.db.query('update jobs_outbox set done_at = now() where id = $1', [job.id]);
      },
      { connection: this.connection, concurrency: 5 },
    );
    this.worker.on('error', (e) => console.error('[worker]', e.message));
    this.worker.on('failed', (job, e) => console.error('[worker] trabajo fallido', job?.id, e.message));
    this.loops.push(loop('relevo', RELAY_EVERY_MS, () => this.relay()));
    this.loops.push(loop('barrido', SWEEP_EVERY_MS, () => this.executions.sweep()));
  }

  async relay(): Promise<void> {
    const { rows } = await this.db.query<{ id: string; ref_id: string }>(
      `select id, ref_id from jobs_outbox
        where done_at is null and queue = $1
          and (dispatched_at is null or dispatched_at < now() - make_interval(secs => $2))
        order by created_at limit 100`,
      [EXECUTION_QUEUE, REDISPATCH_SECONDS],
    );
    for (const job of rows) {
      // Con el mismo jobId, BullMQ ignora lo que ya tiene en cola.
      await this.queue!.add('ejecutar', { refId: job.ref_id }, {
        jobId: job.id,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: true,
        removeOnFail: true,
      });
      await this.db.query('update jobs_outbox set dispatched_at = now() where id = $1', [job.id]);
    }
  }

  async onApplicationShutdown() {
    await Promise.all(this.loops.map((stop) => stop()));
    await this.worker?.close();
    await this.queue?.close();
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

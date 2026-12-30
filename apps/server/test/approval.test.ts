// Aprobación de punta a punta, con cola y worker reales y un destino contado.
// Criterios 2.6 y 2.7.
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Proposal } from '@nexus/contracts';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ExecutionService } from '../src/modules/approvals/execution.service.js';
import { DestinationRejected, OutboundGateway, type OutboundAction } from '../src/modules/outbound/outbound.gateway.js';
import { WorkerModule } from '../src/worker.module.js';
import { appPool, Client, createPerson, startApi, token, until } from './support.js';

const db = appPool();
const redis = new Redis(process.env['REDIS_URL']!);
let app: NestExpressApplication;
let owner: Client;
let marketing: Client;
let agent: Client;
let otherAgent: Client;
let worker: INestApplicationContext | undefined;

const delivered: OutboundAction[] = [];
let behaviour: (a: OutboundAction) => Promise<void> = async () => {};
const gateway: OutboundGateway = {
  async deliver(a) {
    delivered.push(a);
    await behaviour(a);
    return { externalId: `ext-${a.executionId}` };
  },
};
async function startWorker() {
  const module = await Test.createTestingModule({ imports: [WorkerModule] }).overrideProvider(OutboundGateway).useValue(gateway).compile();
  module.useLogger(false);
  worker = await module.init();
}

beforeAll(async () => {
  let url: string;
  ({ app, url } = await startApi());
  const as = async (role: 'propietario' | 'marketing' | 'asesor') => new Client(url, await token(await createPerson(db, role)));
  [owner, marketing, agent, otherAgent] = [await as('propietario'), await as('marketing'), await as('asesor'), await as('asesor')];
});
beforeEach(async () => {
  await redis.flushdb();
  await db.query('update jobs_outbox set done_at = now() where done_at is null');
  await db.query(`update action_proposals set state = 'cancelled' where state in ('pending', 'approved')`);
  delivered.length = 0;
  behaviour = async () => {};
});
afterEach(async () => {
  await worker?.close();
  worker = undefined;
});
afterAll(async () => {
  await app.close();
  redis.disconnect();
  await db.end();
});

const MESSAGE = { kind: 'simulado.mensaje', summary: 'Saludo', payload: { text: 'Hola' } };
const AD = { kind: 'simulado.anuncio', summary: 'Campaña', payload: { text: 'Oferta' }, maxSpendMinor: 5000, currency: 'EUR' };

async function propose(c: Client, input: object = MESSAGE): Promise<Proposal> {
  const res = await c.call('POST', '/proposals', input);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const approve = (c: Client, p: Proposal) => c.call('POST', `/proposals/${p.id}/approve`, { payloadHash: p.payloadHash });
const state = async (p: Proposal) => (await owner.call<Proposal>('GET', `/proposals/${p.id}`)).body.state;
const reaches = (p: Proposal, s: string) => until(async () => (await state(p)) === s, `${p.id} -> ${s}`);

describe('aprobación', () => {
  it('nada sale sin aprobar; al aprobar sale una vez, con el contenido exacto y con rastro', async () => {
    await startWorker();
    const p = await propose(agent);
    await new Promise((r) => setTimeout(r, 1500));
    expect(delivered).toHaveLength(0);

    expect((await approve(agent, p)).status).toBe(200);
    await reaches(p, 'executed');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ kind: p.kind, payload: { text: 'Hola' } });
    expect((await approve(agent, p)).status).toBe(409);

    const { rows } = await db.query('select action, actor_type from audit_log where entity_id = $1 order by id', [p.id]);
    expect(rows).toEqual([
      { action: 'propuesta.creada', actor_type: 'user' },
      { action: 'propuesta.aprobada', actor_type: 'user' },
      { action: 'ejecucion.executed', actor_type: 'system' },
    ]);
  });

  it('solo el propietario aprueba gasto, y cada uno ve lo suyo', async () => {
    const ad = await propose(agent, AD);
    expect((await approve(agent, ad)).status).toBe(403);
    expect((await approve(marketing, ad)).status).toBe(404);
    expect((await otherAgent.call('GET', `/proposals/${ad.id}`)).status).toBe(404);
    expect((await otherAgent.call<Proposal[]>('GET', '/proposals')).body.map((p) => p.id)).not.toContain(ad.id);
    expect((await approve(owner, ad)).status).toBe(200);
  });

  it('exige declarar el gasto cuando lo hay, y solo entonces', async () => {
    expect((await agent.call('POST', '/proposals', { ...AD, maxSpendMinor: undefined, currency: undefined })).status).toBe(400);
    expect((await agent.call('POST', '/proposals', { ...MESSAGE, maxSpendMinor: 5, currency: 'EUR' })).status).toBe(400);
  });

  it('no aprueba algo distinto de lo que se vio', async () => {
    const p = await propose(agent);
    expect((await approve(agent, { ...p, payloadHash: 'f'.repeat(64) })).status).toBe(409);
    expect(await state(p)).toBe('pending');
  });

  it('veinte aprobaciones a la vez producen una sola salida', async () => {
    await startWorker();
    const p = await propose(agent);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => approve(i % 2 ? agent : owner, p)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    await reaches(p, 'executed');
    expect(delivered).toHaveLength(1);
  });

  it('rechazar y retirar cierran la propuesta', async () => {
    const a = await propose(agent);
    expect((await owner.call('POST', `/proposals/${a.id}/reject`, { reason: 'No procede' })).body.state).toBe('rejected');
    expect((await approve(owner, a)).status).toBe(409);
    const b = await propose(agent);
    await approve(agent, b);
    expect((await agent.call('POST', `/proposals/${b.id}/cancel`)).body.state).toBe('cancelled');
    await startWorker();
    await new Promise((r) => setTimeout(r, 1500));
    expect(delivered).toHaveLength(0);
  });
});

describe('ejecución', () => {
  it('un rechazo del destino queda como fallido y no se repite', async () => {
    behaviour = async () => {
      throw new DestinationRejected('no');
    };
    await startWorker();
    const p = await propose(agent);
    await approve(agent, p);
    await reaches(p, 'failed');
    expect(delivered).toHaveLength(1);
  });

  it('un resultado dudoso no se repite: lo cierra una persona', async () => {
    behaviour = async () => {
      throw new Error('conexión cortada');
    };
    await startWorker();
    const p = await propose(agent);
    await approve(agent, p);
    await reaches(p, 'unknown');
    await worker!.get(ExecutionService).run(p.id);
    expect(delivered).toHaveLength(1);
    const res = await agent.call('POST', `/proposals/${p.id}/resolve`, { result: 'executed', note: 'Llegó' });
    expect(res.body.state).toBe('executed');
  });

  it('si el worker muere a mitad, queda en duda y no se reenvía', async () => {
    const p = await propose(agent);
    await approve(agent, p);
    // Deja la huella de un proceso que reclamó y desapareció.
    await db.query(`insert into outbound_executions (approval_id) select id from approvals where proposal_id = $1`, [p.id]);
    await db.query(`update action_proposals set state = 'executing' where id = $1`, [p.id]);
    await startWorker();
    await new Promise((r) => setTimeout(r, 1500));
    expect(await state(p)).toBe('executing');
    expect(delivered).toHaveLength(0);

    // Pasados cinco minutos se marca como dudoso. Solo el administrador puede atrasar el reloj.
    const admin = new pg.Client({ connectionString: process.env['MIGRATION_DATABASE_URL'] });
    await admin.connect();
    await admin.query('set session_replication_role = replica');
    await admin.query(`update nexus.action_proposals set updated_at = now() - interval '6 minutes' where id = $1`, [p.id]);
    await admin.end();
    await worker!.get(ExecutionService).sweep();
    expect(await state(p)).toBe('unknown');
    expect(delivered).toHaveLength(0);
  });

  it('caduca lo que nadie aprobó', async () => {
    const { rows } = await db.query(
      `insert into action_proposals (kind, origin, summary, payload, state, expires_at)
       values ('simulado.mensaje', 'ai', 's', '{"text":"a"}', 'pending', now() - interval '1 minute') returning id, payload_hash "payloadHash"`,
    );
    expect((await approve(owner, rows[0])).status).toBe(409);
    await startWorker();
    await reaches(rows[0], 'expired');
  });
});

describe('parada de emergencia (2.6)', () => {
  const stop = (active: boolean) => owner.call('PUT', '/settings/emergency-stop', { active, reason: 'prueba' });
  afterEach(() => stop(false));

  it('detiene lo ya encolado, impide aprobar y no suelta nada al reanudar', async () => {
    const queued = await Promise.all(Array.from({ length: 5 }, () => propose(agent)));
    for (const p of queued) await approve(agent, p);
    const pending = await propose(agent);

    expect((await stop(true)).body).toMatchObject({ active: true, cancelled: 5 });
    await startWorker();
    expect((await approve(agent, pending)).status).toBe(409);
    await until(async () => (await db.query('select 1 from jobs_outbox where done_at is null')).rowCount === 0, 'cola atendida');
    expect(delivered).toHaveLength(0);

    await stop(false);
    await new Promise((r) => setTimeout(r, 1500));
    expect(delivered).toHaveLength(0);
    expect((await approve(agent, pending)).status).toBe(200);
    await reaches(pending, 'executed');
  });

  it('activada en plena carga, después de responder no empieza ninguna salida', async () => {
    await startWorker();
    const batch = await Promise.all(Array.from({ length: 30 }, () => propose(agent)));
    const approving = Promise.all(batch.map((p) => approve(agent, p)));
    await until(async () => delivered.length > 0, 'primera salida');
    expect((await stop(true)).status).toBe(200);
    // Las reclamadas antes de la parada quedan registradas; ninguna posterior.
    const count = async () => (await db.query('select count(*)::int n from outbound_executions')).rows[0].n;
    const before = await count();
    await approving;
    await new Promise((r) => setTimeout(r, 1500));
    expect(await count()).toBe(before);
    const { rows } = await db.query(`select 1 from action_proposals where state in ('approved', 'executing')
      and id = any($1)`, [batch.map((p) => p.id)]);
    expect(rows).toHaveLength(0);
  });
});

describe('cola (2.7)', () => {
  it('vaciar Redis no pierde ningún trabajo', async () => {
    const batch = await Promise.all(Array.from({ length: 5 }, () => propose(agent)));
    for (const p of batch) await approve(agent, p);
    // Situación tras encolar en Redis y perderlo todo.
    await db.query(`update jobs_outbox set dispatched_at = now() - interval '31 seconds' where done_at is null`);
    await redis.flushdb();
    await startWorker();
    for (const p of batch) await reaches(p, 'executed');
    expect(delivered).toHaveLength(5);
  });

  it('vaciar Redis con el worker en marcha tampoco', async () => {
    await startWorker();
    const batch = await Promise.all(Array.from({ length: 20 }, () => propose(agent)));
    for (const p of batch) {
      await approve(agent, p);
      if (Math.random() < 0.3) await redis.flushdb();
    }
    await redis.flushdb();
    await until(async () => {
      // Adelanta el plazo de reenvío para no esperar 30 segundos.
      await db.query(`update jobs_outbox set dispatched_at = null where done_at is null and dispatched_at < now() - interval '1 second'`);
      return (await Promise.all(batch.map(state))).every((s) => s === 'executed');
    }, 'todas ejecutadas', 15_000);
    expect(delivered).toHaveLength(20);
  });
});

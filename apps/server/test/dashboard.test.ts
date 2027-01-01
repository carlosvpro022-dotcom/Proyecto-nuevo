// Fase 8: el panel dice lo mismo que sus páginas de detalle, y los avisos saltan cuando algo falla de verdad.
import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Alert, Conversation, Dashboard, Message, Opportunity, Proposal, Responses, Results, Sale, Task } from '@nexus/contracts';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUES } from '../src/modules/jobs/queues.js';
import { CredentialsCheck } from '../src/modules/meta/credentials.check.js';
import { AlertsService } from '../src/modules/alerts/alerts.service.js';
import { WorkerModule } from '../src/worker.module.js';
import { FakeMeta, inbound, newCustomer, text, webhook, type Customer } from './meta.js';
import { appPool, Client, createPerson, startApi, token, until } from './support.js';

const db = appPool();
const meta = new FakeMeta();
const redis = new Redis(process.env['REDIS_URL']!);
let admin: pg.Client;
let app: NestExpressApplication;
let url: string;
let worker: INestApplicationContext | null = null;
let owner: Client;
let marta: Client;
let ana: Client;
let luis: Client;
const ids: Record<string, string> = {};

async function startWorker() {
  const module = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
  module.useLogger(false);
  worker = await module.init();
}
const ok = async <T>(who: Client, method: string, path: string, body?: unknown): Promise<T> => {
  const r = await who.call<T>(method, path, body);
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r.body;
};

beforeAll(async () => {
  await redis.flushdb();
  await meta.start();
  admin = new pg.Client({ connectionString: process.env['MIGRATION_DATABASE_URL'], options: '-c search_path=nexus' });
  await admin.connect();
  await admin.query(`update business_profile set currency = 'COP', time_zone = 'America/Bogota'`);
  await admin.query('update jobs_outbox set done_at = now() where done_at is null');
  await admin.query('update conversations set is_archived = true, unread_count = 0');
  ({ app, url } = await startApi());
  const as = async (key: string, role: 'propietario' | 'marketing' | 'asesor') => {
    const p = await createPerson(db, role);
    ids[key] = p.id;
    return new Client(url, await token(p));
  };
  owner = await as('owner', 'propietario');
  marta = await as('marta', 'marketing');
  ana = await as('ana', 'asesor');
  luis = await as('luis', 'asesor');
  await startWorker();
});
afterAll(async () => {
  await admin.query(`delete from ad_insights_daily where ad_external_id = 'panel-1'`);
  await worker?.close();
  await app.close();
  await meta.stop();
  redis.disconnect();
  await admin.end();
  await db.end();
});

const day = (ago = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date(Date.now() - ago * 86_400_000));
const range = (from: string, to = from) => `from=${from}&to=${to}`;
const panel = (who: Client, r = range(day(6), day())) => ok<Dashboard>(who, 'GET', `/dashboard?${r}`);
const processed = () => until(async () => !(await db.query('select 1 from webhook_events where processed_at is null')).rowCount, 'avisos procesados');
async function receive(from: Customer, body = 'Hola') {
  expect(await webhook(url, inbound(from, text(body)).value)).toBe(200);
  await processed();
  const { rows } = await db.query(`select v.id from conversations v join contact_identities i on i.contact_id = v.contact_id where i.value = $1`, [from.userId]);
  return (await ok<Conversation>(owner, 'GET', `/conversations/${rows[0]?.id}`));
}
async function chat(assign?: 'ana' | 'luis') {
  const customer = newCustomer();
  const conv = await receive(customer);
  if (assign) await ok(owner, 'POST', `/conversations/${conv.id}/assign`, { from: null, to: ids[assign] });
  return { customer, conv };
}
async function reply(who: Client, id: string, body = 'Buenas') {
  const messages = await ok<Message[]>(who, 'GET', `/conversations/${id}/messages`);
  await ok(who, 'POST', `/conversations/${id}/messages`, { id: randomUUID(), seenSeq: Math.max(0, ...messages.map((m) => m.seq)), message: { type: 'text', text: body } });
  await until(async () => !(await db.query(`select 1 from messages where conversation_id = $1 and status in ('queued', 'sending')`, [id])).rowCount, 'respuesta enviada');
}
/** Coloca los mensajes de una conversación en el tiempo, por orden. */
async function placeAt(id: string, times: string[]) {
  const { rows } = await admin.query('select id from messages where conversation_id = $1 order by seq', [id]);
  expect(rows).toHaveLength(times.length);
  for (const [i, at] of times.entries()) await admin.query('update messages set sent_at = $2 where id = $1', [rows[i].id, at]);
}

describe('8.1 · el panel', () => {
  it('lo pendiente coincide con cada página, y cada asesor ve lo suyo', async () => {
    const before = { owner: await panel(owner), ana: await panel(ana), luis: await panel(luis) };
    const mine = await chat('ana');
    await chat();
    const now = { owner: await panel(owner), ana: await panel(ana), luis: await panel(luis) };
    expect(now.ana.pending.unread - before.ana.pending.unread).toBe(2);
    expect(now.luis.pending.unread - before.luis.pending.unread).toBe(1);
    expect(now.ana.pending.waiting - before.ana.pending.waiting).toBe(2);
    expect(now.owner.pending.waiting - before.owner.pending.waiting).toBe(2);
    expect(now.owner.pending.unread).toBe((await ok<Conversation[]>(owner, 'GET', '/conversations?unread=true')).length);

    await reply(ana, mine.conv.id);
    expect((await panel(ana)).pending.waiting).toBe(now.ana.pending.waiting - 1);

    await ok(owner, 'POST', '/tasks', { title: 'Llamar', dueAt: new Date(Date.now() - 3_600_000).toISOString(), assignedTo: ids['ana'] });
    expect((await panel(ana)).pending.overdueTasks).toBe(1);
    expect((await ok<Task[]>(ana, 'GET', '/tasks?show=alerts')).length).toBe(1);
    expect((await panel(luis)).pending.overdueTasks).toBe(0);
  });

  it('las aprobaciones que cuenta son las que enseña la lista', async () => {
    const before = (await panel(ana)).pending.approvals;
    await ok(ana, 'POST', '/proposals', { kind: 'simulado.mensaje', summary: 'Una prueba', payload: { text: 'Hola' } });
    for (const who of [owner, marta, ana, luis]) {
      const list = await ok<Proposal[]>(who, 'GET', '/proposals');
      const { pending } = await panel(who);
      expect(pending.approvals).toBe(list.filter((p) => p.state === 'pending' && Date.parse(p.expiresAt) > Date.now()).length);
      expect(pending.unknown).toBe(list.filter((p) => p.state === 'unknown').length);
    }
    expect((await panel(ana)).pending.approvals).toBe(before + 1);
  });

  it('mide cuánto se tarda en contestar, desde el primer mensaje sin respuesta', async () => {
    const d = '2026-03-10';
    const a = await chat('ana');
    await receive(a.customer, '¿Hay alguien?');
    await reply(ana, a.conv.id);
    await reply(ana, a.conv.id, 'Y otra cosa');
    await receive(a.customer, 'Gracias');
    await reply(ana, a.conv.id, 'A ti');
    // 10 minutos desde el primero, no desde el segundo; y luego 2.
    await placeAt(a.conv.id, [`${d}T15:00:00Z`, `${d}T15:08:00Z`, `${d}T15:10:00Z`, `${d}T15:20:00Z`, `${d}T16:00:00Z`, `${d}T16:02:00Z`]);
    const b = await chat('luis');
    await reply(luis, b.conv.id);
    // Fue a las 23:30 en Bogotá: cuenta en ese día, aunque en UTC ya sea el siguiente.
    await placeAt(b.conv.id, ['2026-03-11T04:30:00Z', '2026-03-11T05:30:00Z']);

    expect((await panel(owner, range(d))).responses).toEqual({ answered: 3, medianSeconds: 600, slowSeconds: expect.closeTo(3000, 0) });
    expect((await panel(ana, range(d))).responses).toMatchObject({ answered: 2, medianSeconds: 360 });
    const detail = await ok<Responses>(owner, 'GET', `/dashboard/responses?${range(d)}`);
    expect(detail.answered.map((x) => [x.conversationId, x.seconds])).toEqual([[b.conv.id, 3600], [a.conv.id, 600], [a.conv.id, 120]]);
    expect(detail.answered[0]).toMatchObject({ byName: 'Persona asesor', receivedAt: '2026-03-11T04:30:00.000Z', channel: 'whatsapp' });
    expect((await ok<Responses>(ana, 'GET', `/dashboard/responses?${range(d)}`)).answered.every((x) => x.conversationId === a.conv.id)).toBe(true);
    expect(detail.waiting).toHaveLength((await panel(owner)).pending.waiting);
  });

  it('un mensaje que no salió no cuenta como respuesta', async () => {
    const { conv } = await chat('ana');
    meta.behaviour = (_s, res) => {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'No se puede', code: 131 } }));
      return false;
    };
    await reply(ana, conv.id);
    meta.behaviour = undefined;
    const { waiting } = await ok<Responses>(ana, 'GET', `/dashboard/responses?${range(day())}`);
    expect(waiting.some((w) => w.conversationId === conv.id)).toBe(true);
  });

  it('embudo, ventas, gasto y retorno son los de sus páginas', async () => {
    const { conv } = await chat('ana');
    const o = await ok<Opportunity>(ana, 'POST', '/opportunities', { conversationId: conv.id });
    await admin.query('update opportunities set value_minor = 150000000, currency = $2 where id = $1', [o.id, 'COP']);
    const input = (over: object) => ({ id: randomUUID(), currency: 'COP', items: [{ name: 'Asesoría', quantity: 1, unitPriceMinor: 7_000_000 }], ...over });
    await ok(ana, 'POST', '/sales', input({ opportunityId: o.id }));
    const undone = await ok<Sale>(ana, 'POST', '/sales', input({ contactId: conv.contact.id }));
    await ok(owner, 'POST', `/sales/${undone.id}/cancel`, { reason: 'Error' });
    await admin.query(
      `insert into ad_insights_daily (ad_external_id, campaign_external_id, day, spend_minor) values ('panel-1', 'c', $1, 2000000)`, [day()]);

    for (const who of [owner, marta, ana]) {
      const d = await panel(who);
      const open = await ok<Opportunity[]>(who, 'GET', '/opportunities?state=open');
      for (const stage of d.funnel) expect(stage.count, stage.name).toBe(open.filter((x) => x.stage.id === stage.id).length);
      const sales = (await ok<Sale[]>(who, 'GET', `/sales?${range(d.from, d.to)}`)).filter((s) => !s.cancelled);
      expect(d.sales.count).toBe(sales.length);
      expect(d.sales.totals.find((t) => t.currency === 'COP')?.minor).toBe(sales.filter((s) => s.currency === 'COP').reduce((n, s) => n + s.totalMinor, 0));
    }
    const d = await panel(owner);
    const r = await ok<Results>(owner, 'GET', `/marketing/results?${range(d.from, d.to)}`);
    expect(d.ads).toMatchObject({ spendMinor: r.totals.spendMinor, sales: r.totals.sales, revenueMinor: r.totals.revenueMinor });
    expect(d.ads!.spendMinor).toBeGreaterThanOrEqual(2_000_000);
    expect(d.ads!.ratio).toBeCloseTo(r.totals.revenueMinor / r.totals.spendMinor);
    expect(d.sales.count).toBe(r.totals.sales + r.unattributed.sales);
    expect(d.timeZone).toBe(r.timeZone);
  });

  it('un asesor no ve el gasto, y las fechas se comprueban', async () => {
    expect(await panel(ana)).toMatchObject({ ads: null, ai: null });
    expect((await ana.call('GET', '/dashboard?from=2026-02-02&to=2026-02-01')).status).toBe(400);
    expect((await ana.call('GET', '/dashboard')).status).toBe(400);
    expect((await ana.call('GET', '/sales?from=2026-02-02')).status).toBe(400);
  });
});

describe('8.4 · los avisos', () => {
  const alerts = () => ok<Alert[]>(owner, 'GET', '/alerts');
  const find = async (code: Alert['code']) => (await alerts()).filter((a) => a.code === code);
  const watch = async () => (await new Client(url).call('GET', '/health/vigilancia')).status;

  it('con todo en marcha no hay nada crítico', async () => {
    await admin.query('update jobs_outbox set done_at = coalesce(done_at, now()), failed_at = null where failed_at is not null');
    await until(async () => !(await alerts()).some((a) => a.level === 'critical'), 'sin avisos críticos');
    expect(await watch()).toBe(200);
  });

  it('credencial por caducar: avisa con dos semanas, aprieta con tres días y dice cuándo ya no sirve', async () => {
    const check = worker!.get(CredentialsCheck);
    const inDays = (n: number) => Math.floor(Date.now() / 1000 + n * 86_400);
    await check.run();
    expect(await find('credencial')).toEqual([]);

    meta.credentials['prueba'] = { is_valid: true, expires_at: inDays(10) };
    meta.credentials['pagina'] = { is_valid: true, expires_at: 0, data_access_expires_at: inDays(2) };
    meta.credentials['anuncios'] = { is_valid: true, expires_at: inDays(40) };
    await check.run();
    expect(await find('credencial')).toMatchObject([
      { level: 'critical', title: 'La credencial de la página de Facebook caduca pronto' },
      { level: 'warning', title: 'La credencial de WhatsApp caduca pronto', href: '/atencion/whatsapp' },
    ]);

    meta.credentials['prueba'] = { is_valid: false, expires_at: inDays(-1) };
    delete meta.credentials['anuncios'];
    meta.credentials['pagina'] = { is_valid: true, expires_at: 0 };
    await check.run();
    expect(await find('credencial')).toMatchObject([
      { level: 'critical', title: 'La credencial de WhatsApp no sirve' },
      { level: 'warning', title: 'No se sabe cuándo caduca la credencial de la cuenta publicitaria', detail: 'Meta contestó: No se puede consultar' },
    ]);
    // Lo que se guarda no contiene ninguna credencial.
    expect(JSON.stringify((await db.query('select detail from system_marks')).rows)).not.toContain('credencial-de');
    meta.credentials['prueba'] = { is_valid: true, expires_at: 0 };
    meta.credentials['anuncios'] = { is_valid: true, expires_at: 0 };
    await check.run();
    expect(await find('credencial')).toEqual([]);
  });

  it('un trabajo abandonado se avisa, y el propietario puede reintentarlo', async () => {
    const event = randomUUID();
    await admin.query(`insert into jobs_outbox (queue, ref_id, attempts, dispatched_at, failed_at) values ($2, $1, 20, now(), now())`, [event, QUEUES.webhooks]);
    expect(await find('abandonados')).toMatchObject([{ level: 'critical', detail: expect.stringContaining('1 de avisos de Meta') }]);
    expect(await watch()).toBe(503);
    expect((await marta.call('POST', '/alerts/retry')).status).toBe(403);
    expect(await ok(owner, 'POST', '/alerts/retry')).toEqual({ retried: 1 });
    expect(await find('abandonados')).toEqual([]);
    expect((await db.query(`select 1 from audit_log where action = 'trabajos.reintentados'`)).rowCount).toBe(1);
    await admin.query('update jobs_outbox set done_at = now() where ref_id = $1', [event]);
  });

  it('copia de seguridad: avisa si falta o va con retraso', async () => {
    await admin.query(`delete from system_marks where name = 'copia'`);
    expect(await find('copia')).toMatchObject([{ title: 'Todavía no hay ninguna copia de seguridad' }]);
    await admin.query(`insert into system_marks (name, at) values ('copia', now() - interval '27 hours')`);
    expect(await find('copia')).toMatchObject([{ title: 'La copia de seguridad va con retraso' }]);
    await admin.query(`update system_marks set at = now() where name = 'copia'`);
    expect(await find('copia')).toEqual([]);
  });

  it('recuerda revisar la versión de Meta', async () => {
    const service = app.get(AlertsService);
    expect((await service.list(new Date('2027-09-03T00:00:00Z'))).some((a) => a.code === 'version')).toBe(false);
    expect((await service.list(new Date('2027-09-05T00:00:00Z'))).some((a) => a.code === 'version')).toBe(true);
  });

  // Va al final: para el worker de verdad.
  it('caída y cola atascada: con el worker parado avisa, y al volver no se ha perdido nada', async () => {
    await worker!.close();
    worker = null;
    const customer = newCustomer('Espera');
    expect(await webhook(url, inbound(customer, text('¿Siguen ahí?')).value)).toBe(200);
    // Pasan seis minutos.
    await admin.query(`update system_marks set at = at - interval '6 minutes' where name = 'worker'`);
    await admin.query(`update jobs_outbox set created_at = created_at - interval '6 minutes', run_at = run_at - interval '6 minutes' where done_at is null and failed_at is null`);
    expect(await find('worker')).toMatchObject([{ level: 'critical', title: 'El proceso que envía y recibe está parado' }]);
    expect(await find('cola')).toMatchObject([{ level: 'critical', detail: expect.stringContaining('avisos de Meta') }]);
    expect(await watch()).toBe(503);
    expect((await new Client(url).call('GET', '/health')).status).toBe(200);

    await startWorker();
    await processed();
    await until(async () => (await watch()) === 200, 'todo en orden');
    expect((await db.query('select 1 from messages where body = $1', ['¿Siguen ahí?'])).rowCount).toBe(1);
  });
});

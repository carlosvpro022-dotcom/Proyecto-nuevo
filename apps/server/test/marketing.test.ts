// Fase 7 de punta a punta: campañas, topes, cambios en Meta, resultados, atribución, recomendaciones y envíos a varios. Meta y Anthropic, simulados.
import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AdPayload, Audience, Campaign, CampaignInput, MarketingAi, MarketingOverview, MassSend, Proposal, Recommendation, Research, Results, SendPreview, Strategy } from '@nexus/contracts';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { JobsRunner } from '../src/modules/jobs/jobs.runner.js';
import { AdsSync } from '../src/modules/marketing/ads.sync.js';
import { WorkerModule } from '../src/worker.module.js';
import { ACCOUNT, today } from './ads.js';
import { FakeClaude, found, research } from './claude.js';
import { FakeMeta, inbound, newCustomer, pageWebhook, text, webhook, type Customer, type Sent } from './meta.js';
import { appPool, Client, createPerson, ORIGIN, startApi, token, until } from './support.js';

const db = appPool();
const meta = new FakeMeta();
const claude = new FakeClaude();
const redis = new Redis(process.env['REDIS_URL']!);
let admin: pg.Client;
let app: NestExpressApplication;
let url: string;
let worker: INestApplicationContext;
let owner: Client;
let marta: Client;
let ownerId: string;
let photo: string;
let audienceId: string;
let creativeId: string;

const DAY = 86_400_000;
const CAPS = { dailyMinor: 1_000_000, monthlyMinor: 5_000_000, campaignMinor: 500_000 };
const ok = async <T>(who: Client, method: string, path: string, body?: unknown, status = method === 'POST' ? 201 : 200): Promise<T> => {
  const r = await who.call<T>(method, path, body);
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const no = async (who: Client, method: string, path: string, body?: unknown) => {
  const r = await who.call(method, path, body);
  expect(r.status).toBeGreaterThanOrEqual(400);
  return r.body.message as string;
};
const caps = (over: Partial<typeof CAPS> = {}) => ok<MarketingOverview>(owner, 'PUT', '/marketing/caps', { ...CAPS, ...over });
const sync = () => worker.get(AdsSync).run();

beforeAll(async () => {
  await redis.flushdb();
  await meta.start();
  await claude.start();
  admin = new pg.Client({ connectionString: process.env['MIGRATION_DATABASE_URL'], options: '-c search_path=nexus' });
  await admin.connect();
  await admin.query(`update business_profile set currency = 'COP', country = 'CO', time_zone = 'America/Bogota'`);
  ({ app, url } = await startApi());
  const as = async (role: 'propietario' | 'marketing') => {
    const p = await createPerson(db, role);
    return { id: p.id, client: new Client(url, await token(p)) };
  };
  ({ client: owner, id: ownerId } = await as('propietario'));
  marta = (await as('marketing')).client;
  const module = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
  module.useLogger(false);
  worker = await module.init();
  await until(async () => (await ok<MarketingOverview>(owner, 'GET', '/marketing')).connection?.currency === 'COP', 'cuenta publicitaria leída');
  const up = await fetch(`${url}/api/files?name=moto.jpg&mime=image/jpeg`, {
    method: 'POST', body: Buffer.from('una foto'), headers: { origin: ORIGIN, cookie: `nexus_at=${marta.cookies.get('nexus_at')}`, 'content-type': 'application/octet-stream' },
  });
  photo = ((await up.json()) as { id: string }).id;
  audienceId = (await ok<{ id: string }>(marta, 'POST', '/marketing/audiences', { name: 'Medellín', targeting: { regions: [], cities: [{ key: '502', name: 'Medellín, Antioquia', radiusKm: 30 }], ageMin: 18, ageMax: 65, gender: 'todos', interests: [] } })).id;
  creativeId = (await ok<{ id: string }>(marta, 'POST', '/marketing/creatives', { name: 'Moto roja', headline: 'Tu moto, más cerca', body: 'Escríbenos y te contamos los pasos.', description: '', fileId: photo })).id;
});
beforeEach(async () => {
  meta.behaviour = undefined;
  meta.ads.behaviour = undefined;
  claude.behaviour = undefined;
  await caps();
});
afterAll(async () => {
  await db.query('update ai_settings set enabled = false');
  await worker.close();
  await app.close();
  await meta.stop();
  await claude.stop();
  redis.disconnect();
  await admin.end();
  await db.end();
});

let n = 0;
/** Empiezan ya, ni cinco minutos después: a fin de mes serían del mes siguiente y el gasto de hoy no contaría. */
const soon = (days = 0) => new Date(Math.floor(Date.now() / 1000) * 1000 + days * DAY).toISOString();
const input = (over: Partial<CampaignInput> = {}): CampaignInput => ({
  name: `Campaña ${++n}`, strategyId: null, audienceId, creativeIds: [creativeId], destination: 'whatsapp', isFinancial: true, placements: ['feed', 'facebook_reels'],
  budgetMinor: 100_000, startsAt: soon(), endsAt: soon(10), ...over,
});
const create = async (over: Partial<CampaignInput> = {}) => {
  const v = input(over);
  return { ...v, id: (await ok<{ id: string }>(marta, 'POST', '/marketing/campaigns', v)).id };
};
const view = async (id: string) => (await ok<Campaign[]>(owner, 'GET', '/marketing/campaigns')).find((c) => c.id === id)!;
const propose = async (id: string, action: object, who = marta) => ok<Proposal>(owner, 'GET', `/proposals/${(await ok<{ id: string }>(who, 'POST', `/marketing/campaigns/${id}/actions`, action)).id}`);
const approve = (p: Proposal, who = owner) => ok<Proposal>(who, 'POST', `/proposals/${p.id}/approve`, { payloadHash: p.payloadHash }, 200);
const state = async (p: Proposal) => (await ok<Proposal>(owner, 'GET', `/proposals/${p.id}`)).state;
const settled = async (p: Proposal, wanted = 'executed') => until(async () => (await state(p)) === wanted, `${p.kind} ${wanted}`);
async function run(id: string, action: object) {
  const p = await propose(id, action);
  await approve(p);
  await settled(p);
  return p;
}
/** Creada en Meta, en pausa y con todas sus piezas reconocidas. */
async function created(over: Partial<CampaignInput> = {}) {
  const c = await create(over);
  await run(c.id, { action: 'crear' });
  await until(async () => (await view(c.id)).isLinked, 'campaña enlazada');
  return { ...c, remote: meta.ads.named('campaigns', c.name), adset: meta.ads.named('adsets', c.name) };
}
async function active(over: Partial<CampaignInput> = {}) {
  const c = await created(over);
  await run(c.id, { action: 'activar' });
  return c;
}
/** Deja de contar para los topes de las pruebas siguientes. */
const retire = () => admin.query(`update ad_campaigns set state = case when state in ('active', 'paused') then 'gone' else state end, observed = null, paused_at = null, ends_at = greatest(starts_at + interval '1 second', now() - interval '4 days'), starts_at = now() - interval '9 days'`);

describe('7.2 y 7.4 · nace en pausa, con dos aprobaciones y todo a la vista', () => {
  it('la aprobación enseña gasto máximo, fechas, público, ubicaciones y anuncio, y es justo lo que llega a Meta', async () => {
    const c = await create({ startsAt: soon(1), endsAt: soon(11) });
    const p = await propose(c.id, { action: 'crear' });
    const payload = p.payload as unknown as AdPayload;
    expect(p).toMatchObject({ kind: 'anuncio.crear', state: 'pending', maxSpendMinor: 100_000, currency: 'COP' });
    expect(payload).toMatchObject({
      budgetMinor: 100_000, country: 'CO', timeZone: 'America/Bogota', pageName: 'Página de prueba', isFinancial: true, placements: ['feed', 'facebook_reels'],
      audience: { name: 'Medellín', targeting: { cities: [{ radiusKm: 30 }] } }, ads: [{ headline: 'Tu moto, más cerca', body: 'Escríbenos y te contamos los pasos.', fileId: photo }],
    });
    expect(Date.parse(payload.endsAt) - Date.parse(payload.startsAt)).toBe(10 * DAY);
    // Ni marketing puede aprobarla, ni sale nada mientras tanto.
    expect((await marta.call('POST', `/proposals/${p.id}/approve`, { payloadHash: p.payloadHash })).status).toBe(403);
    expect(meta.ads.of('campaigns')).toHaveLength(0);

    await approve(p);
    await settled(p);
    const remote = meta.ads.named('campaigns', c.name);
    expect(remote).toMatchObject({ status: 'PAUSED', special_ad_categories: ['FINANCIAL_PRODUCTS_SERVICES'], special_ad_category_country: ['CO'] });
    expect(meta.ads.named('adsets', c.name)).toMatchObject({
      campaign_id: remote.id, lifetime_budget: 100_000, end_time: payload.endsAt, start_time: payload.startsAt, destination_type: 'WHATSAPP', promoted_object: { page_id: '444' },
      targeting: {
        age_min: 18, age_max: 65, geo_locations: { cities: [{ key: '502', radius: 30, distance_unit: 'kilometer' }] }, publisher_platforms: ['facebook'],
        facebook_positions: ['feed', 'facebook_reels'], targeting_automation: { advantage_audience: 0 },
      },
    });
    expect(meta.ads.of('adcreatives')[0]!['object_story_spec']).toMatchObject({ page_id: '444', link_data: { name: 'Tu moto, más cerca', message: 'Escríbenos y te contamos los pasos.', link: 'https://api.whatsapp.com/send' } });
    await until(async () => (await view(c.id)).isLinked, 'enlazada');
    expect(await view(c.id)).toMatchObject({ state: 'paused', drift: [], ads: [{ review: 'CAMPAIGN_PAUSED', previewUrl: expect.stringMatching(/^https:\/\/www\.facebook\.com\/ads\/api\/preview_iframe\.php\?d=\d+&t=x$/) }] });

    // Activarla es otra propuesta y otra aprobación, que ya enseña el anuncio pintado por Meta.
    const second = await propose(c.id, { action: 'activar' });
    expect(second).toMatchObject({ kind: 'anuncio.activar', maxSpendMinor: 100_000 });
    expect((second.payload as unknown as AdPayload).ads[0]!.previewUrl).toContain('preview_iframe');
    expect(remote['status']).toBe('PAUSED');
    await approve(second);
    await settled(second);
    expect(remote['status']).toBe('ACTIVE');
    expect(await view(c.id)).toMatchObject({ state: 'active' });

    await run(c.id, { action: 'pausar' });
    expect(remote['status']).toBe('PAUSED');
    expect(await view(c.id)).toMatchObject({ state: 'paused' });
  });

  it('no hay dos operaciones a la vez sobre una campaña, y lo ya usado no cambia por debajo', async () => {
    const c = await create();
    const p = await propose(c.id, { action: 'crear' });
    expect(await no(marta, 'POST', `/marketing/campaigns/${c.id}/actions`, { action: 'crear' })).toMatch(/por decidir/);
    expect(await no(marta, 'PUT', `/marketing/campaigns/${c.id}`, input())).toMatch(/borrador/);
    expect(await no(marta, 'DELETE', `/marketing/campaigns/${c.id}`)).toMatch(/borrador/);
    expect(await no(marta, 'PUT', `/marketing/creatives/${creativeId}`, { name: 'Moto', headline: 'Otra cosa', body: 'Otra', description: '', fileId: photo })).toMatch(/crea uno nuevo/);
    await ok(owner, 'POST', `/proposals/${p.id}/reject`, { reason: 'No' }, 200);
    expect(await view(c.id)).toMatchObject({ state: 'draft', open: [] });
    await ok(marta, 'DELETE', `/marketing/campaigns/${c.id}`);
  });

  it('si Meta rechaza una parte, retira la campaña a medias y vuelve a borrador con el motivo', async () => {
    const c = await create();
    meta.ads.behaviour = (call, res) => {
      if (!call.path.endsWith('/adsets')) return true;
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Presupuesto demasiado bajo', code: 100 } }));
      return false;
    };
    const p = await propose(c.id, { action: 'crear' });
    await approve(p);
    await settled(p, 'failed');
    expect(meta.ads.named('campaigns', c.name)['status']).toBe('DELETED');
    expect(await view(c.id)).toMatchObject({ state: 'draft', externalId: null, lastError: expect.stringContaining('Presupuesto demasiado bajo') });
  });

  it('si se pierde la respuesta, la encuentra en Meta y no la crea dos veces', async () => {
    const c = await create();
    meta.ads.behaviour = (call, res, apply) => {
      if (!call.path.endsWith('/campaigns')) return true;
      apply();
      res.socket!.destroy();
      return false;
    };
    const p = await propose(c.id, { action: 'crear' });
    await approve(p);
    await settled(p);
    expect(meta.ads.of('campaigns').filter((x) => x['name'].startsWith(`${c.name} · `))).toHaveLength(1);
    await sync();
    // Quedó a medias: se sabe, y no se deja activar.
    expect(await view(c.id)).toMatchObject({ state: 'paused', isLinked: false });
    expect(await no(marta, 'POST', `/marketing/campaigns/${c.id}/actions`, { action: 'activar' })).toMatch(/estado que pide|todas las piezas/);
  });
});

describe('7.3 · los topes mandan, aunque alguien apruebe', () => {
  beforeEach(retire);

  it('sin topes no se propone nada, y solo los fija el propietario', async () => {
    await admin.query(`delete from spend_limits where scope = 'anuncios'`);
    const c = await create();
    expect(await no(marta, 'POST', `/marketing/campaigns/${c.id}/actions`, { action: 'crear' })).toMatch(/no ha fijado los topes/);
    expect((await marta.call('PUT', '/marketing/caps', CAPS)).status).toBe(403);
    expect((await caps()).caps).toEqual({ ...CAPS, currency: 'COP' });
    await propose(c.id, { action: 'crear' });
  });

  it('por campaña, por día y por mes', async () => {
    const big = await create({ budgetMinor: 500_001 });
    expect(await no(marta, 'POST', `/marketing/campaigns/${big.id}/actions`, { action: 'crear' })).toMatch(/tope por campaña/);
    // 300.000 en dos días son 150.000 al día.
    await caps({ dailyMinor: 149_999 });
    const quick = await create({ budgetMinor: 300_000, endsAt: soon(2) });
    expect(await no(marta, 'POST', `/marketing/campaigns/${quick.id}/actions`, { action: 'crear' })).toMatch(/tope diario/);
    await caps({ monthlyMinor: 299_999, dailyMinor: 299_999 });
    expect(await no(marta, 'POST', `/marketing/campaigns/${quick.id}/actions`, { action: 'crear' })).toMatch(/tope mensual/);
  });

  it('lo que ya está en marcha cuenta entero, también lo gastado fuera de aquí', async () => {
    await caps({ monthlyMinor: 250_000, dailyMinor: 250_000 });
    await active({ budgetMinor: 200_000 });
    const second = await create({ budgetMinor: 50_001 });
    expect(await no(marta, 'POST', `/marketing/campaigns/${second.id}/actions`, { action: 'crear' })).toMatch(/tope mensual/);
    const third = await create({ budgetMinor: 50_000 });
    const p = await propose(third.id, { action: 'crear' });
    await admin.query(`insert into ad_insights_daily (ad_external_id, campaign_external_id, day, spend_minor) values ('77', '78', (now() at time zone 'America/Bogota')::date, 1)`);
    expect(await no(owner, 'POST', `/proposals/${p.id}/approve`, { payloadHash: p.payloadHash })).toMatch(/tope mensual/);
    await admin.query(`delete from ad_insights_daily where ad_external_id = '77'`);
  });

  it('bajar el tope después de aprobar frena la activación antes de salir', async () => {
    const c = await created();
    const p = await propose(c.id, { action: 'activar' });
    await caps({ campaignMinor: 99_999 });
    expect(await no(owner, 'POST', `/proposals/${p.id}/approve`, { payloadHash: p.payloadHash })).toMatch(/tope por campaña/);
    // Y quien se salte la aplicación choca con la base de datos.
    const q = await db.connect();
    try {
      await q.query('begin');
      await q.query('insert into approvals (proposal_id, approved_hash, approved_by) values ($1, $2, $3)', [p.id, p.payloadHash, ownerId]);
      await expect(q.query(`update action_proposals set state = 'approved' where id = $1`, [p.id])).rejects.toThrow('cap_campaign');
    } finally {
      await q.query('rollback');
      q.release();
    }
    await caps();
    // Aprobada, pero el tope baja antes de que el worker la recoja.
    await admin.query('alter table jobs_outbox disable trigger all');
    await admin.query(`create function nexus.parar() returns trigger language plpgsql as $f$ begin new.run_at := now() + interval '1 hour'; return new; end $f$`);
    await admin.query(`create trigger parar before insert on nexus.jobs_outbox for each row when (new.queue = 'ejecuciones') execute function nexus.parar()`);
    try {
      await approve(p);
      await caps({ campaignMinor: 99_999 });
    } finally {
      await admin.query('drop trigger parar on nexus.jobs_outbox; drop function nexus.parar()');
    }
    await admin.query(`update jobs_outbox set run_at = now() where ref_id = $1`, [p.id]);
    await settled(p, 'cancelled');
    expect(c.remote['status']).toBe('PAUSED');
  });

  it('dos activaciones aprobadas a la vez no suman por encima del tope', async () => {
    await caps({ monthlyMinor: 150_000, dailyMinor: 150_000 });
    const [a, b] = [await created(), await created()];
    const [pa, pb] = [await propose(a.id, { action: 'activar' }), await propose(b.id, { action: 'activar' })];
    const results = await Promise.all([pa, pb].map((p) => owner.call('POST', `/proposals/${p.id}/approve`, { payloadHash: p.payloadHash })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('cambiar el presupuesto pasa por lo mismo y no baja de lo gastado', async () => {
    const c = await active();
    expect(await no(marta, 'POST', `/marketing/campaigns/${c.id}/actions`, { action: 'presupuesto', budgetMinor: 600_000, endsAt: c.endsAt })).toMatch(/tope por campaña/);
    const ad = meta.ads.of('ads').find((x) => x['adset_id'] === c.adset.id)!;
    meta.ads.spend = [{ ad_id: ad.id, campaign_id: c.remote.id, date_start: today(), spend: '80000' }];
    await sync();
    expect(await no(marta, 'POST', `/marketing/campaigns/${c.id}/actions`, { action: 'presupuesto', budgetMinor: 87_000, endsAt: c.endsAt })).toMatch(/10 % por encima/);
    const p = await run(c.id, { action: 'presupuesto', budgetMinor: 200_000, endsAt: c.endsAt });
    expect((p.payload as unknown as AdPayload).before).toMatchObject({ budgetMinor: 100_000 });
    expect(c.adset['lifetime_budget']).toBe(200_000);
    await sync();
    expect(await view(c.id)).toMatchObject({ budgetMinor: 200_000, state: 'active', drift: [] });
    meta.ads.spend = [];
    await sync();
  });
});

describe('7.5 · solo Facebook', () => {
  it('se rechaza cualquier otra ubicación en la pantalla, en la propuesta y en la base de datos', async () => {
    expect((await marta.call('POST', '/marketing/campaigns', { ...input(), placements: ['feed', 'instagram_stories'] })).body.message).toContain('Solo se admiten ubicaciones de Facebook');
    const c = await create();
    await expect(db.query(`update ad_campaigns set placements = array['feed', 'instagram_reels'] where id = $1`, [c.id])).rejects.toThrow('placements');
    await expect(db.query(`update ad_campaigns set placements = '{}' where id = $1`, [c.id])).rejects.toThrow('placements');
    for (const placements of [['feed', 'instagram'], ['stream'], [], null]) {
      await expect(
        db.query(`insert into action_proposals (kind, origin, summary, payload, max_spend_minor, currency, state, created_by, expires_at) values ('anuncio.crear', 'human', 'x', $1, 1, 'COP', 'pending', $2, now() + interval '1 day')`,
          [{ campaignId: c.id, budgetMinor: 1, placements }, ownerId]),
      ).rejects.toThrow();
    }
    // Todo lo que se ha creado en esta prueba lleva las ubicaciones escritas.
    expect(meta.ads.of('adsets').length).toBeGreaterThan(3);
    for (const s of meta.ads.of('adsets')) expect(s['targeting']).toMatchObject({ publisher_platforms: ['facebook'], targeting_automation: { advantage_audience: 0 } });
  });

  it('un anuncio de productos financieros no puede elegir por edad, sexo ni intereses', async () => {
    const t = { regions: [], cities: [], ageMin: 18, ageMax: 65, gender: 'todos', interests: [] };
    for (const over of [{ ageMin: 25 }, { gender: 'mujeres' }, { interests: [{ id: '6003', name: 'Motocicletas' }] }]) {
      const { id } = await ok<{ id: string }>(marta, 'POST', '/marketing/audiences', { name: 'Estrecho', targeting: { ...t, ...over } });
      expect(await no(marta, 'POST', '/marketing/campaigns', input({ audienceId: id }))).toMatch(/productos financieros/);
    }
  });
});

describe('7.6 · lo que se cambia directamente en Meta se ve', () => {
  beforeEach(retire);

  it('presupuesto, estado, ubicaciones y público', async () => {
    const c = await created();
    const activation = await propose(c.id, { action: 'activar' });
    c.adset['lifetime_budget'] = 900_000;
    c.adset['targeting'] = { ...c.adset['targeting'], publisher_platforms: ['facebook', 'otra_red'] };
    c.remote['status'] = 'ACTIVE';
    await sync();
    const seen = await view(c.id);
    expect(seen.drift).toEqual([
      { field: 'status', expected: 'en pausa', found: 'activa' },
      { field: 'budget', expected: expect.stringContaining('100.000'), found: expect.stringContaining('900.000') },
      { field: 'placements', expected: 'Noticias de Facebook, Reels de Facebook', found: 'Noticias de Facebook, Reels de Facebook, otra_red' },
    ]);
    // Lo preparado antes ya no vale, y lo activado por fuera cuenta para el tope con su presupuesto real.
    expect(await no(owner, 'POST', `/proposals/${activation.id}/approve`, { payloadHash: activation.payloadHash })).toMatch(/cambió en Meta/);
    expect((await ok<MarketingOverview>(owner, 'GET', '/marketing')).month.committedMinor).toBe(900_000);
    expect(await no(owner, 'POST', `/marketing/campaigns/${c.id}/accept`)).toMatch(/por decidir/);
    await ok(owner, 'POST', `/proposals/${activation.id}/reject`, { reason: 'Cambió' }, 200);
    expect(await no(owner, 'POST', `/marketing/campaigns/${c.id}/accept`)).toMatch(/corregirlo en Meta: ubicaciones/);
    // Se puede pausar desde aquí aunque no se activara aquí.
    await run(c.id, { action: 'pausar' });
    expect(c.remote['status']).toBe('PAUSED');
    c.adset['targeting'] = { ...c.adset['targeting'], publisher_platforms: ['facebook'] };
    await sync();
    expect((await view(c.id)).drift.map((d) => d.field)).toEqual(['budget']);
    await ok(owner, 'POST', `/marketing/campaigns/${c.id}/accept`, undefined, 200);
    await sync();
    expect(await view(c.id)).toMatchObject({ budgetMinor: 900_000, drift: [], state: 'paused' });
  });

  it('un cambio de última hora, que aún no se ha leído, también frena la activación', async () => {
    const c = await created();
    const p = await propose(c.id, { action: 'activar' });
    c.adset['lifetime_budget'] = 400_000;
    await approve(p);
    await settled(p, 'failed');
    expect(c.remote['status']).toBe('PAUSED');
    await until(async () => (await view(c.id)).drift.length === 1, 'diferencia detectada');
  });

  it('una campaña borrada en Meta, y otra creada allí', async () => {
    const c = await active();
    c.remote['status'] = 'DELETED';
    meta.ads.items.set('123', { id: '123', kind: 'campaigns', name: 'Hecha a mano', status: 'ACTIVE' });
    await sync();
    expect(await view(c.id)).toMatchObject({ state: 'gone', drift: [{ field: 'gone', found: 'borrada en Meta' }] });
    expect((await ok<MarketingOverview>(owner, 'GET', '/marketing')).outside).toContainEqual({ id: '123', name: 'Hecha a mano', status: 'ACTIVE' });
    meta.ads.items.delete('123');
  });

  it('si Meta no responde, se avisa y se conserva lo último leído', async () => {
    const before = meta.ads.account;
    meta.ads.account = undefined as never;
    await sync();
    const o = await ok<MarketingOverview>(owner, 'GET', '/marketing');
    expect(o.connection).toMatchObject({ connected: true, currency: 'COP', error: expect.any(String) });
    meta.ads.account = before;
    await sync();
    expect((await ok<MarketingOverview>(owner, 'GET', '/marketing')).connection!.error).toBeNull();
  });
});

const customer = async (body = 'Hola', referral?: object, over?: Customer) => {
  const c = over ?? newCustomer(`Persona ${randomUUID().slice(0, 6)}`);
  const m = inbound(c, text(body), referral ? { referral } : {});
  expect(await webhook(url, m.value)).toBe(200);
  await until(async () => !(await db.query('select 1 from webhook_events where processed_at is null')).rowCount, 'aviso procesado');
  const { rows } = await db.query<{ id: string }>('select contact_id id from contact_identities where value = $1', [c.phone]);
  return { ...c, id: rows[0]!.id, message: m };
};
const sell = (contactId: string, totalMinor: number) =>
  ok<{ id: string }>(owner, 'POST', '/sales', { id: randomUUID(), contactId, source: 'desconocido', currency: 'COP', items: [{ name: 'Crédito', quantity: 1, unitPriceMinor: totalMinor }] });

describe('7.7 y 7.8 · resultados y de qué anuncio viene cada venta', () => {
  let c: Awaited<ReturnType<typeof active>>;
  let ad: string;
  beforeAll(async () => {
    await retire();
    await caps();
    c = await active();
    ad = meta.ads.of('ads').find((x) => x['adset_id'] === c.adset.id)!.id;
  });
  const results = (from = today(7), to = today()) => ok<Results>(owner, 'GET', `/marketing/results?from=${from}&to=${to}`);

  it('el gasto coincide con el de la cuenta, en sus fechas y su zona horaria, y se corrige si Meta lo corrige', async () => {
    meta.ads.spend = [
      { ad_id: ad, campaign_id: c.remote.id, date_start: today(), spend: '12500.40', impressions: '900', clicks: '31', chats: 4 },
      { ad_id: ad, campaign_id: c.remote.id, date_start: today(1), spend: '8000', impressions: '700', clicks: '20', chats: 1 },
      { ad_id: '123123', ad_name: 'Anuncio viejo', campaign_id: '4141', campaign_name: 'Hecha a mano', date_start: today(2), spend: '3000' },
      { ad_id: '123123', campaign_id: '4141', date_start: today(20), spend: '999' },
    ];
    await sync();
    const r = await results();
    expect(r).toMatchObject({ timeZone: 'America/Bogota', currency: 'COP', totals: { spendMinor: 23_500, accountMinor: 23_500 } });
    expect(r.rows).toMatchObject([
      { adName: 'Moto roja', campaignId: c.id, spendMinor: 20_500, impressions: 1600, clicks: 51, metaConversations: 5 },
      { adName: 'Anuncio viejo', campaignId: null, campaignName: 'Hecha a mano', spendMinor: 3000 },
    ]);
    expect((await results(today(), today())).totals.spendMinor).toBe(12_500);
    meta.ads.spend = meta.ads.spend.slice(0, 1).map((s) => ({ ...s, spend: '12000' }));
    await sync();
    expect((await results()).totals).toMatchObject({ spendMinor: 12_000, accountMinor: 12_000 });
  });

  it('una venta se sigue hasta su anuncio; sin origen conocido queda sin atribuir', async () => {
    const before = (await results()).unattributed;
    const referral = { source_type: 'ad', source_id: ad, source_url: 'https://fb.me/x', headline: 'Tu moto, más cerca', ctwa_clid: 'clic-secreto-1' };
    const a = await customer('Vi el anuncio', referral);
    // El aviso repetido no suma.
    await webhook(url, a.message.value);
    const b = await customer('Hola');
    await sell(a.id, 2_000_000);
    await sell(b.id, 700_000);
    const r = await results();
    expect(r.rows.find((x) => x.adId === ad)).toMatchObject({ arrivals: 1, sales: 1, revenueMinor: 2_000_000 });
    expect(r.unattributed).toEqual({ sales: before.sales + 1, revenueMinor: before.revenueMinor + 700_000 });
    expect(r.sales.find((s) => s.totalMinor === 2_000_000)!.ad).toMatchObject({ id: ad, name: 'Moto roja', campaignName: c.name });
    expect(r.sales.find((s) => s.totalMinor === 700_000)!.ad).toBeNull();
  });

  it('también por Messenger, al abrir la conversación y al volver a ella, y aunque se unan las fichas', async () => {
    const person = `psid-${randomUUID().slice(0, 8)}`;
    const at = { sender: { id: person }, recipient: { id: '444' } };
    const referral = { source: 'ADS', type: 'OPEN_THREAD', ad_id: ad, ads_context_data: { ad_title: 'Tu moto' } };
    await pageWebhook(url, { messaging: [{ ...at, timestamp: Date.now() - 5000, postback: { mid: `m.${person}`, title: 'Empezar', referral } }] });
    await pageWebhook(url, { messaging: [{ ...at, timestamp: Date.now() - 1000, referral }] });
    await pageWebhook(url, { messaging: [{ ...at, timestamp: Date.now(), referral: { source: 'SHORTLINK', ref: 'x' } }] });
    await until(async () => (await db.query('select 1 from webhook_events where processed_at is null')).rowCount === 0, 'procesado');
    const contact = (await db.query<{ id: string }>('select contact_id id from contact_identities where value = $1', [person])).rows[0]!.id;
    expect((await db.query('select 1 from attribution_touches where contact_id = $1', [contact])).rowCount).toBe(2);
    const w = await customer('La misma persona por WhatsApp');
    await ok(owner, 'POST', `/contacts/${w.id}/merge`, { from: contact }, 200);
    await sell(w.id, 333_000);
    expect((await results()).sales.find((s) => s.totalMinor === 333_000)!.ad).toMatchObject({ id: ad });
  });

  it('borrar los datos de una persona quita su clic y conserva la cuenta del anuncio', async () => {
    const a = await customer('Hola', { source_type: 'ad', source_id: ad, headline: 'x', ctwa_clid: 'clic-secreto-2' });
    const before = (await results()).rows.find((x) => x.adId === ad)!.arrivals;
    await ok(owner, 'DELETE', `/contacts/${a.id}`);
    const { rows } = await db.query('select * from attribution_touches where contact_id = $1', [a.id]);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('clic-secreto');
    expect(JSON.stringify(rows)).not.toContain(a.message.id);
    expect((await results()).rows.find((x) => x.adId === ad)!.arrivals).toBe(before);
  });
});

const aiOn = () => ok(owner, 'PUT', '/ai/settings', { enabled: true, model: 'claude-opus-5-6', autoDraft: false, autoAnalysis: false, monthlyCapUsd: 1000 });
async function ask(body: object) {
  const { id } = await ok<{ id: string }>(marta, 'POST', '/marketing/ai', body);
  await until(async () => !(await db.query(`select 1 from ai_runs where id = $1 and state in ('queued', 'running')`, [id])).rowCount, 'IA terminada');
  return (await ok<MarketingAi>(marta, 'GET', '/marketing/ai')).runs.find((r) => r.id === id)!;
}

describe('7.9 · las recomendaciones traen datos, motivo y efecto, y no se aplican solas', () => {
  const list = () => ok<Recommendation[]>(marta, 'GET', '/marketing/recommendations');
  let c: Awaited<ReturnType<typeof active>>;
  beforeAll(async () => {
    await retire();
    await admin.query(`update ad_recommendations set state = 'dismissed'`);
    await caps();
    c = await active();
    const ad = meta.ads.of('ads').find((x) => x['adset_id'] === c.adset.id)!;
    meta.ads.spend = [{ ad_id: ad.id, campaign_id: c.remote.id, date_start: today(), spend: '60000', impressions: '4000', clicks: '12' }];
    await sync();
    await aiOn();
  });

  it('una regla avisa de que gasta sin resultado; prepararla deja una propuesta y nada más', async () => {
    const r = (await list()).find((x) => x.campaignId === c.id && x.state === 'open')!;
    expect(r).toMatchObject({ action: 'pausar', origin: 'rule', reason: expect.any(String), effect: expect.stringContaining('40.000') });
    expect(r.data[0]).toContain('60.000');
    expect(c.remote['status']).toBe('ACTIVE');
    await sync();
    expect((await list()).filter((x) => x.campaignId === c.id)).toHaveLength(1);
    const { id } = await ok<{ id: string }>(marta, 'POST', `/marketing/recommendations/${r.id}/prepare`);
    expect(await ok<Proposal>(owner, 'GET', `/proposals/${id}`)).toMatchObject({ kind: 'anuncio.pausar', state: 'pending' });
    expect(c.remote['status']).toBe('ACTIVE');
    expect((await list()).find((x) => x.id === r.id)!.state).toBe('prepared');
    await ok(owner, 'POST', `/proposals/${id}/reject`, { reason: 'Esperemos' }, 200);
  });

  it('las de la IA se descartan si citan cifras que no están en los resultados o piden algo imposible', async () => {
    const good = { campana: 'A1', accion: 'presupuesto', presupuesto: 150_000, titulo: 'Subir el presupuesto', datos: ['12 clics', '4000 impresiones'], motivo: 'Pocos clics todavía para decidir.', efecto: 'Habría más datos para comparar.' };
    claude.behaviour = (a) => (a.task === 'recomendar' ? {
      recomendaciones: [
        good,
        { ...good, titulo: 'Cifra inventada', datos: ['87 clics'] },
        { ...good, titulo: 'Sin datos', datos: [] },
        { ...good, titulo: 'Por encima del tope', presupuesto: 9_000_000 },
        { ...good, titulo: 'Campaña que no existe', campana: 'A99' },
      ],
    } : undefined as never);
    const writes = meta.ads.calls.length;
    const approvals = (await db.query('select 1 from approvals')).rowCount;
    expect(await ask({ task: 'recomendar' })).toMatchObject({ state: 'done', result: { count: 1 } });
    const [r] = (await list()).filter((x) => x.origin === 'ai');
    expect(r).toMatchObject({ title: 'Subir el presupuesto', budgetMinor: 150_000, data: ['12 clics', '4000 impresiones'], state: 'open' });
    expect(meta.ads.calls.length).toBe(writes);
    expect((await db.query('select 1 from approvals')).rowCount).toBe(approvals);
    expect(JSON.stringify(claude.asked.at(-1)!.body)).not.toMatch(/Persona [0-9a-f]{6}/);
    // Ni con una propuesta, lo que no trae datos, motivo y efecto no cabe en la base de datos.
    await expect(db.query(`insert into ad_recommendations (action, title, data, reason, effect, origin, rule) values ('revisar', 'x', '[]', 'x', 'x', 'rule', 'x')`)).rejects.toThrow();
  });
});

describe('7.1 · el recorrido completo', () => {
  it('investigación, estrategia, público, creatividad, campaña y resultados', async () => {
    await retire();
    await aiOn();
    await ok(owner, 'POST', '/ai/knowledge', { kind: 'precio', title: 'Plazos', body: 'Créditos de 12 a 36 meses.', isActive: true });
    claude.behaviour = (a) => {
      if (a.task === 'buscar') return found([{ url: 'https://www.example.org/motos', title: 'Informe del sector', cited_text: 'En 2026 se matricularon 900.000 motos.' }]);
      if (a.task !== 'investigar') return undefined as never;
      const plazos = a.block('conocimiento').find((k: { titulo: string }) => k.titulo === 'Plazos').ref;
      return research({
        hallazgos: [
          { texto: 'Se matricularon 900.000 motos en 2026.', fuente: 'W1' },
          { texto: 'El plazo llega a 36 meses.', fuente: plazos },
          { texto: 'El 75 % prefiere pagar en efectivo.', fuente: 'W1' },
          { texto: 'Lo dice todo el mundo.', fuente: 'W9' },
        ],
      });
    };
    claude.asked.length = 0;
    const asked = { task: 'investigar', goal: 'Más solicitudes de crédito para motos', web: true };
    const run = await ask(asked);
    expect(run).toMatchObject({ state: 'done' });
    const result = run.result as Research;
    // Lo que su fuente no dice no se enseña, y se avisa.
    expect(result.findings).toEqual([{ text: 'Se matricularon 900.000 motos en 2026.', source: '1' }, { text: 'El plazo llega a 36 meses.', source: '2' }]);
    expect(result.warnings).toContain('Se descartaron 2 hallazgos porque su fuente no los respaldaba');
    expect(run.sources).toEqual([{ kind: 'web', title: 'Informe del sector', url: 'https://www.example.org/motos' }, { kind: 'conocimiento', title: 'Plazos', text: 'Créditos de 12 a 36 meses.' }]);
    // La búsqueda no lleva nada del negocio, y lo que llega de la web va a una petición sin herramientas.
    const [search, answer] = claude.asked;
    expect(search!.body.tools).toHaveLength(1);
    expect(JSON.stringify(search!.body)).not.toContain('36 meses');
    expect(answer!.body.tools).toBeUndefined();
    const { rows } = await db.query<{ cost_micros: number }>('select cost_micros from ai_runs where id = $1', [run.id]);
    expect(rows[0]!.cost_micros).toBe(5000 * 4 + 300 * 20 + 2 * 10_000 + 1000 * 4 + 200 * 20);

    const strategy = await ok<{ id: string }>(marta, 'POST', '/marketing/strategies', { ...{ name: result.strategy.name, body: { ...result.strategy, name: undefined } }, runId: run.id });
    const saved = (await ok<Strategy[]>(marta, 'GET', '/marketing/strategies')).find((s) => s.id === strategy.id)!;
    expect(saved).toMatchObject({ name: 'Motos sin vueltas', version: 1, sources: run.sources });
    await ok(marta, 'PUT', `/marketing/strategies/${saved.id}`, { name: 'Motos', body: saved.body });
    expect((await db.query('select name, version from strategy_versions where strategy_id = $1 order by version', [saved.id])).rows).toEqual([{ name: 'Motos sin vueltas', version: 1 }, { name: 'Motos', version: 2 }]);

    const { id: lookup } = await ok<{ id: string }>(marta, 'POST', '/marketing/lookups', { kind: 'ciudad', query: 'mede' });
    await until(async () => (await ok<{ items: unknown }>(marta, 'GET', `/marketing/lookups/${lookup}`)).items !== null, 'ciudades');
    expect(await ok(marta, 'GET', `/marketing/lookups/${lookup}`)).toEqual({ items: [{ key: '502', name: 'Medellín, Antioquia' }], error: null });
    const audience = async () => (await ok<Audience[]>(marta, 'GET', '/marketing/audiences')).find((a) => a.id === audienceId)!;
    await until(async () => Boolean((await audience()).reach), 'alcance');
    expect((await audience()).reach).toMatchObject({ from: 120_000, to: 180_000 });

    const texts = await ask({ task: 'redactar', strategyId: saved.id });
    const option = (texts.result as { options: Array<{ headline: string; body: string; description: string; blocked: string[] }> }).options[0]!;
    expect(option.blocked).toEqual([]);
    const creative = await ok<{ id: string }>(marta, 'POST', '/marketing/creatives', { name: 'De la IA', headline: option.headline, body: option.body, description: option.description, fileId: photo });
    const c = await active({ strategyId: saved.id, creativeIds: [creative.id, creativeId] });
    expect(meta.ads.of('ads').filter((a) => a['adset_id'] === c.adset.id)).toHaveLength(2);
    const ad = meta.ads.of('ads').find((a) => a['adset_id'] === c.adset.id && a['name'].startsWith('De la IA'))!;
    meta.ads.spend = [{ ad_id: ad.id, campaign_id: c.remote.id, date_start: today(), spend: '5000', impressions: '100', clicks: '3', chats: 1 }];
    await sync();
    const person = await customer('Hola', { source_type: 'ad', source_id: ad.id });
    await sell(person.id, 444_000);
    const r = await ok<Results>(marta, 'GET', `/marketing/results?from=${today()}&to=${today()}`);
    expect(r.rows.find((x) => x.adId === ad.id)).toMatchObject({ adName: 'De la IA', spendMinor: 5000, arrivals: 1, sales: 1, revenueMinor: 444_000 });
  });

  it('un texto con una cifra que no consta sale marcado, y sin web no se busca', async () => {
    claude.behaviour = (a) => (a.task === 'redactar' ? { versiones: [{ titulo: 'Al 0,9 % mensual', texto: 'Hasta en 36 meses. Escríbenos.', descripcion: '' }] } : undefined as never);
    const { id } = (await ok<Strategy[]>(marta, 'GET', '/marketing/strategies'))[0]!;
    expect((await ask({ task: 'redactar', strategyId: id })).result).toMatchObject({ options: [{ blocked: [expect.stringContaining('0,9')] }] });
    claude.asked.length = 0;
    await ask({ task: 'investigar', goal: 'Más solicitudes', web: false });
    expect(claude.asked.map((a) => a.task)).toEqual(['investigar']);
  });
});

describe('7.10 · envío a varios', () => {
  let label: string;
  const people: Record<string, { id: string } & Customer> = {};
  const consent = (id: string, granted: boolean) => ok(owner, 'POST', `/contacts/${id}/consents`, { channel: 'whatsapp', granted, evidence: 'Lo dijo en el local' }, 200);
  const body = (over: object = {}) => ({
    name: 'Promo de enero', labelIds: [label], template: { name: 'campana', language: 'es' }, header: [], body: ['{nombre}', 'precios especiales'], unitCostMinor: 60, officeHours: false, expected: 0, ...over,
  });
  const mine = (phone: string | undefined) => meta.messages.filter((m: Sent) => m.body.to === phone);
  const show = async (name: string) => (await ok<MassSend[]>(marta, 'GET', '/marketing/sends')).find((s) => s.name === name)!;
  const clean = async () => {
    for (const p of Object.values(people)) await consent(p.id, true);
    await db.query('update contacts set is_blocked = false');
  };

  beforeAll(async () => {
    await until(async () => (await owner.call('GET', '/whatsapp')).body.templates.some((t: { name: string }) => t.name === 'campana'), 'plantillas');
    label = (await ok<{ id: string }>(owner, 'POST', '/labels', { name: 'Promo', color: '#15803d' })).id;
    for (const name of ['Lucía Pérez', 'Mario "el Rápido"', 'Sara', 'Baja', 'SinPermiso', 'Bloqueado']) {
      people[name] = await customer('Hola', undefined, newCustomer(name));
      await ok(owner, 'PUT', `/contacts/${people[name].id}/labels`, { labelIds: [label] });
    }
    for (const name of ['Lucía Pérez', 'Mario "el Rápido"', 'Sara', 'Baja', 'Bloqueado']) await consent(people[name]!.id, true);
    await consent(people['Baja']!.id, false);
    await ok(owner, 'PATCH', `/contacts/${people['Bloqueado']!.id}`, { isBlocked: true });
  });

  it('excluye bajas, bloqueos y a quien no dio permiso, y lo enseña con el coste antes de aprobar', async () => {
    const preview = await ok<SendPreview>(marta, 'POST', '/marketing/sends/preview', { labelIds: [label] }, 200);
    expect(preview).toMatchObject({ count: 3, excluded: { no_consent: 1, opted_out: 1, blocked: 1, no_address: 0 } });
    expect(await no(marta, 'POST', '/marketing/sends', body({ expected: 6 }))).toMatch(/ahora son 3/);
    expect(await no(marta, 'POST', '/marketing/sends', body({ expected: 3, template: { name: 'bienvenida', language: 'es' } }))).toMatch(/categoría de promoción/);

    const before = meta.messages.length;
    const p = await ok<Proposal>(marta, 'GET', `/proposals/${(await ok<{ id: string }>(marta, 'POST', '/marketing/sends', body({ expected: 3 }))).id}`);
    expect(p).toMatchObject({ kind: 'masivo.enviar', maxSpendMinor: 180, currency: 'COP', payload: { count: 3, excluded: { opted_out: 1 }, labels: ['Promo'] } });
    expect(meta.messages.length).toBe(before);
    // La lista aprobada no admite a nadie más.
    await expect(db.query(`insert into message_campaign_recipients (campaign_id, contact_id) values ($1, $2)`, [p.payload['sendId'], people['Baja']!.id])).rejects.toThrow('cerrada');

    // Entre la aprobación y el envío, Sara se da de baja.
    await consent(people['Sara']!.id, false);
    await approve(p, marta);
    await until(async () => (await show('Promo de enero')).state === 'done', 'envío terminado');
    expect((await show('Promo de enero')).counts).toMatchObject({ total: 3, sent: 2, skipped: 1, pending: 0 });
    expect(mine(people['Lucía Pérez']!.phone).map((m) => m.body.template.components[0].parameters)).toEqual([[{ type: 'text', text: 'Lucía' }, { type: 'text', text: 'precios especiales' }]]);
    expect(mine(people['Mario "el Rápido"']!.phone)[0]!.body.template.components[0].parameters[0].text).toBe('Mario');
    for (const name of ['Sara', 'Baja', 'SinPermiso', 'Bloqueado']) expect(mine(people[name]!.phone)).toEqual([]);
  });

  it('se para, se reanuda y no repite a nadie', async () => {
    await clean();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let count = 0;
    // El primero sale; los demás esperan en la puerta.
    meta.behaviour = async () => {
      if (++count > 1) await gate;
      return true;
    };
    const before = meta.messages.length;
    const { id } = await ok<{ id: string }>(marta, 'POST', '/marketing/sends', body({ name: 'Con pausa', expected: 6 }));
    await approve(await ok<Proposal>(marta, 'GET', `/proposals/${id}`), marta);
    await until(async () => (await show('Con pausa')).counts.sent >= 1, 'primer envío');
    const send = await show('Con pausa');
    await ok(marta, 'POST', `/marketing/sends/${send.id}/pause`, undefined, 200);
    expect(await show('Con pausa')).toMatchObject({ state: 'paused', pausedReason: 'Lo pausó una persona' });
    release();
    await until(async () => (await show('Con pausa')).counts.queued === 0, 'lo que estaba saliendo termina');
    await ok(marta, 'POST', `/marketing/sends/${send.id}/resume`, undefined, 200);
    await until(async () => (await show('Con pausa')).state === 'done', 'terminado');
    const sent = meta.messages.slice(before).map((m) => m.body.to);
    expect(sent.sort()).toEqual(Object.values(people).map((p) => p.phone).sort());
  });

  it('la parada de emergencia lo detiene y volver es una decisión; un resultado en duda no se repite', async () => {
    const before = meta.messages.length;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    meta.behaviour = async (sent, res) => {
      await gate;
      if (sent.body.to !== people['Lucía Pérez']!.phone) return true;
      res.socket!.destroy();
      return false;
    };
    const { id } = await ok<{ id: string }>(marta, 'POST', '/marketing/sends', body({ name: 'Con parada', expected: 6 }));
    await approve(await ok<Proposal>(marta, 'GET', `/proposals/${id}`), marta);
    await until(async () => meta.messages.length > before, 'empieza a salir');
    await ok(owner, 'PUT', '/settings/emergency-stop', { active: true, reason: 'Prueba' });
    const inFlight = meta.messages.length;
    release();
    await until(async () => (await show('Con parada')).state === 'paused', 'detenido');
    await new Promise((r) => setTimeout(r, 500));
    const frozen = meta.messages.length;
    // Solo termina lo que ya había salido por la puerta.
    expect(frozen).toBe(inFlight);
    expect(frozen - before).toBeLessThan(6);
    await ok(owner, 'PUT', '/settings/emergency-stop', { active: false, reason: 'Ya' });
    await new Promise((r) => setTimeout(r, 500));
    expect(meta.messages.length).toBe(frozen);
    const s = await show('Con parada');
    expect(s).toMatchObject({ state: 'paused' });
    await ok(marta, 'POST', `/marketing/sends/${s.id}/resume`, undefined, 200);
    await until(async () => (await show('Con parada')).state === 'done', 'terminado');
    expect((await show('Con parada')).counts).toMatchObject({ unknown: 1, sent: 5 });
    expect(meta.messages.slice(before).map((m) => m.body.to).sort()).toEqual(Object.values(people).map((p) => p.phone).sort());
  });

  it('un mensaje distinto del aprobado, o para otra persona, no entra ni desde dentro', async () => {
    const { rows } = await db.query<{ parent: string; approver: string; message: object; conversation: string }>(
      `select m.id parent, a.approved_by approver, m.payload -> 'message' message, c.id conversation from message_campaigns s join action_proposals m on m.id = s.proposal_id
         join approvals a on a.proposal_id = m.id, conversations c where s.name = 'Con pausa' and c.contact_id = $1 and c.channel = 'whatsapp'`, [people['Baja']!.id]);
    const r = rows[0]!;
    const { rows: made } = await db.query<{ id: string; hash: string }>(
      `insert into action_proposals (kind, origin, summary, payload, state, created_by, parent_id, expires_at) values ('whatsapp.mensaje', 'human', 'x', $1, 'pending', $2, $3, now() + interval '1 hour') returning id, payload_hash hash`,
      [{ conversationId: r.conversation, to: { phone: '1' }, message: r.message }, r.approver, r.parent]);
    await expect(db.query('insert into approvals (proposal_id, approved_hash, approved_by) values ($1, $2, $3)', [made[0]!.id, made[0]!.hash, r.approver])).rejects.toThrow('no está en la lista aprobada');
  });

  it('fuera del horario de la Ley 2300 espera', async () => {
    const at = async (local: string) => (await db.query<{ ok: boolean }>(`select in_office_hours(($1)::timestamp at time zone 'America/Bogota') ok`, [local])).rows[0]!.ok;
    expect(await Promise.all(['2027-01-04 06:59', '2027-01-04 07:00', '2027-01-04 18:59', '2027-01-04 19:00', '2027-01-09 07:59', '2027-01-09 08:00', '2027-01-09 15:00', '2027-01-10 10:00'].map(at)))
      .toEqual([false, true, true, false, false, true, false, false]);
  });
});

it('la cuenta publicitaria es la configurada y el relevo sigue sano', async () => {
  expect(meta.ads.calls.filter((c) => c.path.includes('act_')).every((c) => c.path.startsWith(`/${ACCOUNT}/`))).toBe(true);
  await worker.get(JobsRunner).relay();
  expect((await db.query('select 1 from jobs_outbox where failed_at is not null')).rowCount).toBe(0);
});

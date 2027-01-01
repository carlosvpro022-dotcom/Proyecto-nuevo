// Criterios 2.1, 2.2 y 2.3: cada ruta, con cada rol.
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Role } from '@nexus/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appPool, Client, createPerson, startApi, token, type Person } from './support.js';

const ALL: Role[] = ['propietario', 'marketing', 'asesor'];
const OWNER: Role[] = ['propietario'];
const ID = '00000000-0000-4000-8000-000000000000';

/** Quién entra en cada ruta. Una ruta nueva sin fila aquí hace fallar la prueba. */
const STAFF: Role[] = ['propietario', 'marketing'];
const ROUTES: Record<string, 'public' | 'webhook' | 'partial' | Role[]> = {
  'GET /api/health': 'public',
  'GET /api/health/vigilancia': 'public',
  'GET /api/dashboard': ALL,
  'GET /api/dashboard/responses': ALL,
  'GET /api/alerts': STAFF,
  'POST /api/alerts/retry': OWNER,
  'POST /api/auth/login': 'public',
  'POST /api/auth/invitation': 'public',
  'POST /api/auth/refresh': 'public',
  'POST /api/auth/logout': 'public',
  'GET /api/auth/me': 'partial',
  'POST /api/auth/mfa/enroll': 'partial',
  'POST /api/auth/mfa/verify': 'partial',
  'GET /api/ai/settings': STAFF,
  'PUT /api/ai/settings': OWNER,
  'GET /api/ai/runs': STAFF,
  'GET /api/ai/knowledge': ALL,
  'POST /api/ai/knowledge': OWNER,
  'PUT /api/ai/knowledge/:id': OWNER,
  'DELETE /api/ai/knowledge/:id': OWNER,
  'GET /api/ai/conversations/:id': ALL,
  'POST /api/ai/conversations/:id/runs': ALL,
  'GET /api/ai/conversations/:id/transcript': OWNER,
  'GET /api/ai/cases': OWNER,
  'POST /api/ai/cases': OWNER,
  'POST /api/ai/cases/runs': OWNER,
  'POST /api/ai/cases/:id/runs': OWNER,
  'PUT /api/ai/cases/:id/verdict': OWNER,
  'DELETE /api/ai/cases/:id': OWNER,
  'GET /api/users': OWNER,
  'POST /api/users': OWNER,
  'PATCH /api/users/:id': OWNER,
  'POST /api/users/:id/access-link': OWNER,
  'GET /api/audit': OWNER,
  'GET /api/settings/business': ALL,
  'PUT /api/settings/business': OWNER,
  'GET /api/settings/emergency-stop': ALL,
  'PUT /api/settings/emergency-stop': OWNER,
  'GET /api/proposals': ALL,
  'POST /api/proposals': ALL,
  'GET /api/proposals/:id': ALL,
  'POST /api/proposals/:id/approve': ALL,
  'POST /api/proposals/:id/reject': ALL,
  'POST /api/proposals/:id/cancel': ALL,
  'POST /api/proposals/:id/resolve': ALL,
  'GET /api/settings/messenger': ALL,
  'PUT /api/settings/messenger': OWNER,
  'GET /api/webhooks/whatsapp': 'webhook',
  'POST /api/webhooks/whatsapp': 'webhook',
  'GET /api/webhooks/facebook': 'webhook',
  'POST /api/webhooks/facebook': 'webhook',
  'GET /api/page': STAFF,
  'POST /api/page/actions': STAFF,
  'GET /api/conversations': ALL,
  'POST /api/conversations': ALL,
  'GET /api/conversations/team': ALL,
  'GET /api/conversations/stats': STAFF,
  'GET /api/conversations/:id': ALL,
  'PATCH /api/conversations/:id': ALL,
  'GET /api/conversations/:id/messages': ALL,
  'POST /api/conversations/:id/messages': ALL,
  'GET /api/conversations/:id/drafts': ALL,
  'POST /api/conversations/:id/assign': ALL,
  'POST /api/conversations/:id/read': ALL,
  'POST /api/conversations/:id/unread': ALL,
  'GET /api/contacts': ALL,
  'PATCH /api/contacts/:id': ALL,
  'PUT /api/contacts/:id/labels': ALL,
  'POST /api/contacts/:id/merge': ALL,
  'POST /api/contacts/:id/unmerge': ALL,
  'POST /api/contacts/import': STAFF,
  'POST /api/contacts/:id/consents': ALL,
  'GET /api/contacts/:id/export': OWNER,
  'DELETE /api/contacts/:id': OWNER,
  'GET /api/pipeline': ALL,
  'PUT /api/pipeline': STAFF,
  'GET /api/opportunities': ALL,
  'POST /api/opportunities': ALL,
  'GET /api/opportunities/:id': ALL,
  'PATCH /api/opportunities/:id': ALL,
  'POST /api/opportunities/:id/lose': ALL,
  'POST /api/opportunities/:id/reopen': ALL,
  'GET /api/tasks': ALL,
  'POST /api/tasks': ALL,
  'PATCH /api/tasks/:id': ALL,
  'GET /api/products': ALL,
  'POST /api/products': STAFF,
  'PUT /api/products/:id': STAFF,
  'GET /api/sales': ALL,
  'POST /api/sales': ALL,
  'POST /api/sales/:id/cancel': STAFF,
  'GET /api/labels': ALL,
  'POST /api/labels': STAFF,
  'PUT /api/labels/:id': STAFF,
  'DELETE /api/labels/:id': STAFF,
  'GET /api/rules': STAFF,
  'POST /api/rules': STAFF,
  'PUT /api/rules/:id': STAFF,
  'DELETE /api/rules/:id': STAFF,
  'POST /api/files': ALL,
  'GET /api/files/:id': ALL,
  'GET /api/whatsapp': ALL,
  'POST /api/whatsapp/sync': ALL,
  'GET /api/events': ALL,
  'GET /api/marketing': STAFF,
  'PUT /api/marketing/caps': OWNER,
  'GET /api/marketing/strategies': STAFF,
  'POST /api/marketing/strategies': STAFF,
  'PUT /api/marketing/strategies/:id': STAFF,
  'GET /api/marketing/audiences': STAFF,
  'POST /api/marketing/audiences': STAFF,
  'PUT /api/marketing/audiences/:id': STAFF,
  'POST /api/marketing/lookups': STAFF,
  'GET /api/marketing/lookups/:id': STAFF,
  'GET /api/marketing/creatives': STAFF,
  'POST /api/marketing/creatives': STAFF,
  'PUT /api/marketing/creatives/:id': STAFF,
  'GET /api/marketing/campaigns': STAFF,
  'POST /api/marketing/campaigns': STAFF,
  'PUT /api/marketing/campaigns/:id': STAFF,
  'DELETE /api/marketing/campaigns/:id': STAFF,
  'POST /api/marketing/campaigns/:id/actions': STAFF,
  'POST /api/marketing/campaigns/:id/accept': OWNER,
  'GET /api/marketing/results': STAFF,
  'GET /api/marketing/recommendations': STAFF,
  'POST /api/marketing/recommendations/:id/prepare': STAFF,
  'POST /api/marketing/recommendations/:id/dismiss': STAFF,
  'GET /api/marketing/ai': STAFF,
  'POST /api/marketing/ai': STAFF,
  'GET /api/marketing/sends': STAFF,
  'POST /api/marketing/sends': STAFF,
  'POST /api/marketing/sends/preview': STAFF,
  'POST /api/marketing/sends/:id/pause': STAFF,
  'POST /api/marketing/sends/:id/resume': STAFF,
};

const db = appPool();
let app: NestExpressApplication;
let url: string;
const people = {} as Record<Role, Person>;

beforeAll(async () => {
  ({ app, url } = await startApi());
  for (const role of ALL) people[role] = await createPerson(db, role);
});
afterAll(async () => {
  await app.close();
  await db.end();
});

/** Petición sin cuerpo: si el acceso pasa, contesta otra cosa (200, 400, 404), nunca 401/403. */
async function hit(route: string, accessToken?: string) {
  const [method, path] = route.split(' ') as [string, string];
  const client = new Client(url, accessToken);
  if (route === 'GET /api/events') return client.status(path.replace('/api', ''));
  const res = await client.call(method, path.replace('/api', '').replace(':id', ID));
  // Los testigos de esta prueba no tienen sesión en Supabase. Si es él quien
  // la rechaza, la petición ya había superado nuestro control de acceso.
  return res.status === 401 && res.body.message !== 'Inicia sesión' ? 'pasó el control' : res.status;
}
const guarded = Object.entries(ROUTES).filter(([, a]) => a !== 'public' && a !== 'webhook');

describe('acceso', () => {
  it('la tabla cubre exactamente las rutas que existen', () => {
    const stack = ((app.getHttpAdapter().getInstance() as any).router.stack as any[]).filter((l) => l.route);
    const real = stack.flatMap((l) => Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route.path}`));
    expect(real.length).toBeGreaterThan(10);
    expect(real.sort()).toEqual(Object.keys(ROUTES).sort());
  });

  it.each(guarded)('%s exige sesión', async (route) => {
    expect(await hit(route)).toBe(401);
    expect(await hit(route, 'no-es-un-testigo')).toBe(401);
  });

  for (const role of ALL) {
    it.each(guarded)(`%s como ${role}`, async (route, access) => {
      const status = await hit(route, await token(people[role]));
      if (access === 'partial' || (access as Role[]).includes(role)) expect([401, 403]).not.toContain(status);
      else expect(status).toBe(403);
    });
  }

  it.each(['propietario', 'marketing'] as const)('%s no trabaja sin doble factor', async (role) => {
    const aal1 = await token(people[role], 'aal1');
    for (const [route, access] of guarded) {
      const status = await hit(route, aal1);
      if (access === 'partial') expect(status, route).not.toBe(403);
      else expect(status, route).toBe(403);
    }
  });

  it('un asesor que activó el doble factor ya no entra sin él', async () => {
    const p = await createPerson(db, 'asesor', { mfa: true });
    expect(await hit('GET /api/proposals', await token(p, 'aal1'))).toBe(403);
    expect(await hit('GET /api/proposals', await token(p))).toBe(200);
  });

  it('rechaza testigos caducados, de otro emisor o de alguien ajeno al negocio', async () => {
    const p = people.asesor;
    expect(await hit('GET /api/proposals', await token(p, 'aal2', { expired: true }))).toBe(401);
    expect(await hit('GET /api/proposals', await token(p, 'aal2', { issuer: 'https://otro.example' }))).toBe(401);
    expect(await hit('GET /api/proposals', await token({ ...p, authId: ID }))).toBe(401);
  });

  it('desactivar a una persona la expulsa al momento', async () => {
    const owner = new Client(url, await token(people.propietario));
    const p = await createPerson(db, 'asesor');
    const theirs = new Client(url, await token(p));
    expect((await theirs.call('GET', '/proposals')).status).toBe(200);
    expect((await owner.call('PATCH', `/users/${p.id}`, { disabled: true })).status).toBe(200);
    expect((await theirs.call('GET', '/proposals')).status).toBe(401);
  });

  it('una web ajena no puede usar la sesión', async () => {
    const c = new Client(url, await token(people.propietario));
    const body = { active: true, reason: 'ataque' };
    expect((await c.call('PUT', '/settings/emergency-stop', body, { origin: 'https://otra.example' })).status).toBe(403);
    expect((await c.call('PUT', '/settings/emergency-stop', body, { origin: '' })).status).toBe(403);
    const read = await c.call('GET', '/settings/emergency-stop', undefined, { origin: 'https://otra.example' });
    expect(read.headers.get('access-control-allow-origin')).toBeNull();
    expect(read.body.active).toBe(false);
  });

  it('nunca se queda sin propietario, ni con dos bajas a la vez', async () => {
    await db.query(`update users set status = 'disabled' where role = 'propietario'`);
    const [a, b] = [await createPerson(db, 'propietario'), await createPerson(db, 'propietario')];
    const [ca, cb] = [new Client(url, await token(a)), new Client(url, await token(b))];
    const results = await Promise.all([
      ca.call('PATCH', `/users/${b.id}`, { disabled: true }),
      cb.call('PATCH', `/users/${a.id}`, { role: 'asesor' }),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const { rows } = await db.query(`select 1 from users where role = 'propietario' and status = 'active'`);
    expect(rows).toHaveLength(1);
  });
});

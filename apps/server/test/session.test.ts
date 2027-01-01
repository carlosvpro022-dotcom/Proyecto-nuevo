// Criterio 2.3 y acceso completo, contra el servidor de identidad real de Supabase.
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Role } from '@nexus/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appPool, Client, createPerson, startApi, token } from './support.js';
import { totp } from './totp.js';

const PASSWORD = 'una-contraseña-larga';
const db = appPool();
let app: NestExpressApplication;
let url: string;
let owner: Client;

beforeAll(async () => {
  ({ app, url } = await startApi());
  owner = new Client(url, await token(await createPerson(db, 'propietario')));
});
afterAll(async () => {
  await app.close();
  await db.end();
});

function parse(link: string) {
  const u = new URL(link);
  const p = new URLSearchParams(u.hash.slice(1));
  expect(u.search).toBe('');
  return { type: p.get('tipo'), token: p.get('clave') };
}
async function invite(role: Role) {
  const email = `${randomUUID()}@pruebas.local`;
  const res = await owner.call('POST', '/users', { email, name: 'Nueva', role });
  expect(res.status).toBe(201);
  return { email, id: res.body.user.id as string, link: parse(res.body.link) };
}
async function join(role: Role) {
  const person = await invite(role);
  const c = new Client(url);
  const res = await c.call('POST', '/auth/invitation', { ...person.link, password: PASSWORD });
  expect(res.status).toBe(204);
  return { ...person, c, setCookie: res.setCookie };
}

describe('sesión real', () => {
  it('asesor: invitación, contraseña, entrada y salida', async () => {
    const { c, email, link, setCookie } = await join('asesor');
    for (const cookie of setCookie) expect(cookie).toMatch(/HttpOnly.*SameSite=Strict/i);
    expect((await c.call('GET', '/auth/me')).body).toMatchObject({ user: { email, role: 'asesor', status: 'active' }, session: 'complete' });
    expect((await c.call('GET', '/proposals')).status).toBe(200);

    // El enlace no sirve dos veces.
    expect((await new Client(url).call('POST', '/auth/invitation', { ...link, password: PASSWORD })).status).toBe(400);

    await c.call('POST', '/auth/logout');
    expect(c.cookies.size).toBe(0);
    expect((await c.call('GET', '/auth/me')).status).toBe(401);

    expect((await c.call('POST', '/auth/login', { email, password: 'otra-contraseña-mala' })).status).toBe(401);
    expect((await c.call('POST', '/auth/login', { email, password: PASSWORD })).status).toBe(204);

    // Renueva la sesión sin volver a pedir la contraseña.
    c.cookies.delete('nexus_at');
    expect((await c.call('POST', '/auth/refresh')).status).toBe(204);
    expect((await c.call('GET', '/proposals')).status).toBe(200);
  });

  it('marketing: no pasa hasta completar el doble factor, y luego lo necesita siempre', async () => {
    const { c, email, id } = await join('marketing');
    expect((await c.call('GET', '/auth/me')).body.session).toBe('mfa_enroll');
    expect((await c.call('GET', '/proposals')).body.code).toBe('mfa_required');

    const factor = (await c.call('POST', '/auth/mfa/enroll')).body;
    expect(factor.qrCode).toContain('svg');
    expect((await c.call('POST', '/auth/mfa/verify', { factorId: factor.factorId, code: '000000' })).status).toBe(401);
    expect((await c.call('POST', '/auth/mfa/verify', { factorId: factor.factorId, code: totp(factor.secret) })).status).toBe(204);
    expect((await c.call('GET', '/proposals')).status).toBe(200);

    // Quien solo tiene la contraseña no entra ni puede registrar otro teléfono.
    const thief = new Client(url);
    expect((await thief.call('POST', '/auth/login', { email, password: PASSWORD })).status).toBe(204);
    expect((await thief.call('GET', '/auth/me')).body.session).toBe('mfa_verify');
    expect((await thief.call('GET', '/proposals')).status).toBe(403);
    expect((await thief.call('POST', '/auth/mfa/enroll')).status).toBe(400);

    // Con el código, sí.
    expect((await thief.call('POST', '/auth/mfa/verify', { code: totp(factor.secret, Date.now() + 30_000) })).status).toBe(204);
    expect((await thief.call('GET', '/proposals')).status).toBe(200);

    // Pérdida del teléfono: el propietario genera un enlace y se empieza de nuevo.
    const link = parse((await owner.call('POST', `/users/${id}/access-link`)).body.link);
    expect(link.type).toBe('recovery');
    // Hasta que se use el enlace nadie entra, ni con sesión abierta ni con la contraseña antigua.
    expect((await thief.call('GET', '/proposals')).status).toBe(401);
    expect((await new Client(url).call('POST', '/auth/login', { email, password: PASSWORD })).status).toBe(401);
    const back = new Client(url);
    expect((await back.call('POST', '/auth/invitation', { ...link, password: 'otra-contraseña-larga' })).status).toBe(204);
    expect((await back.call('GET', '/auth/me')).body.session).toBe('mfa_enroll');
    // Las sesiones anteriores, incluida la de quien tuviera el teléfono, ya no se renuevan.
    expect((await thief.call('POST', '/auth/refresh')).status).toBe(401);
    expect((await c.call('POST', '/auth/refresh')).status).toBe(401);
  });

  it('recuperar el acceso cierra las sesiones anteriores, aunque se repita la contraseña', async () => {
    const { c, id } = await join('asesor');
    const old = new Client(url);
    for (const [k, v] of c.cookies) old.cookies.set(k, v);
    // El testigo lleva segundos enteros: el nuevo tiene que ser posterior.
    await new Promise((r) => setTimeout(r, 1_100));
    const link = parse((await owner.call('POST', `/users/${id}/access-link`)).body.link);
    const back = new Client(url);
    expect((await back.call('POST', '/auth/invitation', { ...link, password: PASSWORD })).status).toBe(204);
    expect((await back.call('GET', '/proposals')).status).toBe(200);
    expect((await old.call('GET', '/proposals')).status).toBe(401);
    expect((await old.call('POST', '/auth/refresh')).status).toBe(401);
    expect((await back.call('POST', '/auth/refresh')).status).toBe(204);
  });

  it('no entra quien existe en Supabase pero está desactivado', async () => {
    const { c, email, id } = await join('asesor');
    await owner.call('PATCH', `/users/${id}`, { disabled: true });
    expect((await c.call('POST', '/auth/login', { email, password: PASSWORD })).status).toBe(401);
    expect((await owner.call('POST', `/users/${id}/access-link`)).status).toBe(400);

    // Reactivar no resucita la contraseña antigua: hace falta un enlace nuevo.
    expect((await owner.call('PATCH', `/users/${id}`, { disabled: false })).body.status).toBe('invited');
    expect((await c.call('POST', '/auth/login', { email, password: PASSWORD })).status).toBe(401);
    const link = parse((await owner.call('POST', `/users/${id}/access-link`)).body.link);
    expect((await c.call('POST', '/auth/invitation', { ...link, password: PASSWORD })).status).toBe(204);
    expect((await c.call('GET', '/proposals')).status).toBe(200);
  });

  it('nadie restablece su propio acceso desde el panel', async () => {
    const me = (await owner.call('GET', '/auth/me')).body.user.id as string;
    expect((await owner.call('POST', `/users/${me}/access-link`)).status).toBe(400);
  });

  it('frena los intentos repetidos sobre una cuenta', async () => {
    const c = new Client(url);
    const email = `${randomUUID()}@pruebas.local`;
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await c.call('POST', '/auth/login', { email, password: 'x' })).status);
    expect(codes.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('no repite correos', async () => {
    const { email } = await invite('asesor');
    expect((await owner.call('POST', '/users', { email, name: 'Otra', role: 'asesor' })).status).toBe(409);
  });
});

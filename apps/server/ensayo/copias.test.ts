// Criterio 8.3: se copia una instalación con datos y se restaura en otra recién creada, con otras claves.
// Levanta dos juegos de servicios aparte de los de desarrollo y los borra al terminar. Necesita Docker y `npm run build`.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Contact, EmergencyStop, Proposal, Sale } from '@nexus/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, ORIGIN, until } from '../test/support.js';
import { totp } from '../test/totp.js';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const PASSWORD = 'una-contraseña-larga';
const EMAIL = 'duena@pruebas.local';
const PHOTO = Buffer.from('una foto que hay que recuperar entera'.repeat(5000));
const KEY = 'ab'.repeat(32);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-ensayo-'));
const copies = path.join(work, 'copias');
const children: ChildProcess[] = [];

interface Site {
  project: string;
  envFile: string;
  env: Record<string, string>;
  url: string;
}
const compose = (s: Pick<Site, 'project' | 'envFile'>, ...args: string[]) =>
  execFileSync('docker', ['compose', '-p', s.project, '-f', 'infra/compose.yaml', '--env-file', s.envFile, ...args], { cwd: ROOT, stdio: 'pipe', env: clean });
// Sin las variables de quien lo lanza: cada juego usa solo las suyas.
const clean = { PATH: process.env['PATH']!, HOME: process.env['HOME']!, ...(process.env['DOCKER_HOST'] ? { DOCKER_HOST: process.env['DOCKER_HOST'] } : {}) };

function site(name: string, offset: number): Site {
  const envFile = path.join(work, `${name}.env`);
  execFileSync('node', ['scripts/claves-locales.mjs', envFile, String(offset)], { cwd: ROOT });
  fs.appendFileSync(envFile, `S3_ID=ensayo\nS3_SECRETO=${randomUUID()}\n`);
  const env: Record<string, string> = {};
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const key = /^([A-Z_\d]+)=/.exec(line)?.[1];
    if (key) env[key] = line.slice(key.length + 1).replace(/^'|'$/g, '');
  }
  const port = 4200 + offset;
  return {
    project: `nexus-ensayo-${name}`, envFile, url: `http://127.0.0.1:${port}`,
    env: { ...clean, PATH: `${path.join(work, 'bin')}:${clean.PATH}`, ...env, PORT: String(port), COPIAS_CLAVE: KEY, COPIAS_DIR: copies },
  };
}
const run = (s: Site, script: string, args: string[] = [], over: Record<string, string> = {}) => {
  try {
    return execFileSync('node', [`apps/server/dist/cli/${script}.js`, ...args], { cwd: ROOT, env: { ...s.env, ...over }, encoding: 'utf8', stdio: 'pipe' });
  } catch (e) {
    throw new Error((e as { stderr: string }).stderr, { cause: e });
  }
};
async function start(s: Site, script: string): Promise<ChildProcess> {
  const child = spawn('node', [`apps/server/dist/${script}.js`], { cwd: ROOT, env: s.env, stdio: 'inherit' });
  children.push(child);
  if (script === 'main.api') await until(() => fetch(`${s.url}/api/health`).then((r) => r.ok, () => false), 'API en marcha', 30_000);
  return child;
}
const sql = async (s: Site, text: string, values: unknown[] = [], as: 'MIGRATION_DATABASE_URL' | 'DATABASE_URL' = 'MIGRATION_DATABASE_URL') => {
  const c = new pg.Client({ connectionString: s.env[as]!, options: '-c search_path=nexus' });
  await c.connect();
  try {
    return (await c.query<{ id: string }>(text, values)).rows;
  } finally {
    await c.end();
  }
};
const schemaOf = (s: Site) =>
  execFileSync(path.join(work, 'bin', 'pg_dump'), ['--schema-only', '--no-owner', '--schema=nexus', s.env['MIGRATION_DATABASE_URL']!], { encoding: 'utf8', env: clean })
    .split('\n').filter((l) => !/^(--|\\)/.test(l)).join('\n');

const a = site('origen', 11);
/** El almacén de Supabase habla el mismo protocolo que Cloudflare R2. */
const external = { COPIAS_S3_URL: `${a.env['STORAGE_URL']}/s3/externo`, COPIAS_S3_ID: a.env['S3_ID']!, COPIAS_S3_SECRETO: a.env['S3_SECRETO']!, COPIAS_S3_REGION: 'local' };
const b = site('destino', 12);
let bApi: ChildProcess;
let bWorker: ChildProcess;
const saved = { secret: '', photo: '', sale: '', approved: '', pending: '', external: '' };

beforeAll(async () => {
  // Las herramientas tienen que ser de la versión del servidor; aquí, las de su propia imagen.
  fs.mkdirSync(path.join(work, 'bin'));
  for (const tool of ['pg_dump', 'pg_restore']) {
    const flags = ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSSLMODE'].map((v) => `-e ${v}`).join(' ');
    fs.writeFileSync(path.join(work, 'bin', tool), `#!/bin/sh\nexec docker run --rm -i --network host ${flags} postgres:17-alpine ${tool} "$@"\n`, { mode: 0o755 });
  }
  for (const s of [a, b]) compose(s, 'up', '-d', '--wait');
});
afterAll(() => {
  for (const c of children) c.kill();
  for (const s of [a, b]) compose(s, 'down', '-v');
  fs.rmSync(work, { recursive: true });
});

describe('8.3 · copia y restauración', () => {
  it('una instalación con datos se copia cifrada', async () => {
    run(a, 'migrate');
    const link = new URLSearchParams(new URL(/http\S+/.exec(run(a, 'create-owner', [EMAIL, 'Dueña']))![0]).hash.slice(1));
    await start(a, 'main.api');
    const c = new Client(a.url);
    const ok = async <T>(method: string, route: string, body?: unknown) => {
      const r = await c.call<T>(method, route, body);
      expect(r.status, `${route} ${JSON.stringify(r.body)}`).toBeLessThan(300);
      return r.body;
    };
    await ok('POST', '/auth/invitation', { type: link.get('tipo'), token: link.get('clave'), password: PASSWORD });
    const factor = await ok<{ factorId: string; secret: string }>('POST', '/auth/mfa/enroll');
    saved.secret = factor.secret;
    await ok('POST', '/auth/mfa/verify', { factorId: factor.factorId, code: totp(factor.secret) });

    await ok('PUT', '/settings/business', { name: 'Negocio de ensayo', country: 'CO', currency: 'COP', timeZone: 'America/Bogota' });
    const cookie = `nexus_at=${c.cookies.get('nexus_at')}`;
    const up = await fetch(`${a.url}/api/files?name=foto.jpg&mime=image/jpeg`, { method: 'POST', body: PHOTO, headers: { origin: ORIGIN, cookie, 'content-type': 'application/octet-stream' } });
    saved.photo = ((await up.json()) as { id: string }).id;
    const [contact] = await sql(a, `insert into contacts (name) values ('Rosa Secreta') returning id`);
    saved.sale = (await ok<Sale>('POST', '/sales', { id: randomUUID(), contactId: contact!.id, currency: 'COP', items: [{ name: 'Asesoría', quantity: 1, unitPriceMinor: 5_000_000 }] })).id;
    const propose = async (summary: string) => (await ok<Proposal>('POST', '/proposals', { kind: 'simulado.mensaje', summary, payload: { text: summary } })).id;
    saved.pending = await propose('Sin decidir');
    saved.approved = await propose('Aprobada y sin salir');
    const p = await ok<Proposal>('GET', `/proposals/${saved.approved}`);
    await ok('POST', `/proposals/${p.id}/approve`, { payloadHash: p.payloadHash });

    expect(run(a, 'copia')).toMatch(/Copia hecha en/);
    const [folder] = fs.readdirSync(copies);
    const everything = fs.readdirSync(path.join(copies, folder!), { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    expect(everything.length).toBe(4);
    for (const f of everything) {
      const bytes = fs.readFileSync(path.join(f.parentPath, f.name));
      for (const secret of ['Rosa Secreta', EMAIL, 'PGDMP', 'una foto que']) expect(bytes.includes(secret), `${f.name}: ${secret}`).toBe(false);
    }
    expect(await sql(a, `select 1 from system_marks where name = 'copia' and at > now() - interval '1 minute'`)).toHaveLength(1);
  });

  it('sale a un almacén externo, conserva las últimas y no da por buena una a medias', async () => {
    const rest = (route: string, init: RequestInit = {}) =>
      fetch(`${a.env['STORAGE_URL']}${route}`, { method: 'POST', ...init, headers: { authorization: `Bearer ${a.env['AUTH_SECRET_KEY']}`, 'content-type': 'application/json' } });
    expect((await rest('/bucket', { body: JSON.stringify({ id: 'externo', name: 'externo' }) })).status).toBe(200);
    const seen = async () => ((await (await rest('/object/list/externo', { body: '{"prefix":""}' })).json()) as Array<{ name: string }>).map((o) => o.name).sort();
    for (const o of ['copia-20200101T000000Z/datos', 'ajeno.txt']) await rest(`/object/externo/${o}`, { body: '{}' });
    const mark = async () => JSON.stringify(await sql(a, `select at from system_marks where name = 'copia'`));
    const before = await mark();
    const other = path.join(work, 'otra');

    // Ni con una clave mala ni a medio configurar se da la copia por hecha.
    expect(() => run(a, 'copia', [], { ...external, COPIAS_S3_SECRETO: 'otro', COPIAS_DIR: other })).toThrow(/almacén externo respondió 403/);
    expect(() => run(a, 'copia', [], { COPIAS_S3_URL: external.COPIAS_S3_URL, COPIAS_DIR: other })).toThrow(/Falta COPIAS_S3_ID y COPIAS_S3_SECRETO/);
    expect(await mark()).toBe(before);

    // El nombre lleva el segundo. En la carpeta queda solo la última del día, por muchos intentos que haya.
    await new Promise((r) => setTimeout(r, 1100));
    expect(run(a, 'copia', [], { ...external, COPIAS_DIR: other })).toMatch(/en el almacén externo/);
    expect(fs.readdirSync(other)).toHaveLength(1);
    expect(await mark()).not.toBe(before);
    const [first] = (await seen()).filter((n) => n.startsWith('copia-'));
    expect(first).not.toMatch(/2020/);
    await new Promise((r) => setTimeout(r, 1100));
    run(a, 'copia', [], { ...external, COPIAS_DIR: other, COPIAS_A_CONSERVAR: '1' });
    const left = await seen();
    expect(left).toHaveLength(2);
    expect(left).toContain('ajeno.txt');
    expect(left).not.toContain(first);
    saved.external = left.find((n) => n !== 'ajeno.txt')!;
  });

  it('no restaura con otra clave, con un archivo tocado ni encima de otros datos', async () => {
    const folder = path.join(copies, fs.readdirSync(copies)[0]!);
    expect(() => run(b, 'restaurar', [folder], { COPIAS_CLAVE: 'cd'.repeat(32) })).toThrow(/la clave no es la suya o está dañada/);
    expect(() => run(a, 'restaurar', [folder])).toThrow(/ya tiene datos de Nexus/);
    const broken = path.join(work, 'tocada');
    fs.cpSync(folder, broken, { recursive: true });
    const bytes = fs.readFileSync(path.join(broken, 'datos'));
    bytes[500]! ^= 1;
    fs.writeFileSync(path.join(broken, 'datos'), bytes);
    expect(() => run(b, 'restaurar', [broken])).toThrow(/está dañada/);
    expect(await sql(b, `select 1 from pg_namespace where nspname = 'nexus'`)).toHaveLength(0);
  });

  it('en un entorno limpio queda todo: datos, archivos, accesos y candados', async () => {
    expect(() => run(b, 'restaurar', ['copia-20200101T000000Z'], external)).toThrow(/ninguna copia completa/);
    const began = Date.now();
    // Desde fuera, como si el equipo de origen ya no existiera.
    expect(run(b, 'restaurar', [saved.external], external)).toMatch(/con 1 archivos[\s\S]*cancelado 2 propuestas/);
    console.log(`Restaurado en ${((Date.now() - began) / 1000).toFixed(1)} s`);
    expect(schemaOf(b)).toBe(schemaOf(a));
    expect(run(b, 'migrate')).toMatch(/ya estaba al día/);

    // La misma persona entra con su contraseña y su teléfono de siempre.
    bApi = await start(b, 'main.api');
    bWorker = await start(b, 'main.worker');
    const c = new Client(b.url);
    expect((await c.call('POST', '/auth/login', { email: EMAIL, password: PASSWORD })).status).toBe(204);
    expect((await c.call('GET', '/contacts')).status).toBe(403);
    expect((await c.call('POST', '/auth/mfa/verify', { code: totp(saved.secret, Date.now() + 30_000) })).status).toBe(204);
    expect((await c.call<Contact[]>('GET', '/contacts')).body).toMatchObject([{ name: 'Rosa Secreta' }]);
    expect((await c.call<Sale[]>('GET', '/sales')).body).toMatchObject([{ id: saved.sale, totalMinor: 5_000_000 }]);
    const photo = await fetch(`${b.url}/api/files/${saved.photo}`, { headers: { cookie: `nexus_at=${c.cookies.get('nexus_at')}` } });
    expect(Buffer.from(await photo.arrayBuffer()).equals(PHOTO)).toBe(true);

    // Lo aprobado antes de la copia no sale otra vez.
    await until(async () => !(await sql(b, 'select 1 from jobs_outbox where done_at is null')).length, 'trabajos atendidos', 30_000);
    expect((await c.call<EmergencyStop>('GET', '/settings/emergency-stop')).body).toMatchObject({ active: true });
    for (const id of [saved.approved, saved.pending]) expect((await c.call<Proposal>('GET', `/proposals/${id}`)).body.state).toBe('cancelled');
    expect(await sql(b, 'select 1 from outbound_executions')).toHaveLength(0);

    // Los candados de la base de datos siguen puestos.
    await expect(sql(b, 'delete from messages', [], 'DATABASE_URL')).rejects.toThrow(/permission denied/);
    await expect(sql(b, `update audit_log set action = 'otra'`, [], 'DATABASE_URL')).rejects.toThrow(/permission denied/);
    await expect(sql(b, `update action_proposals set state = 'executing' where id = $1`, [saved.approved], 'DATABASE_URL')).rejects.toThrow();
  });

  it('8.4 · si se mata un proceso, el vigilante externo lo nota', async () => {
    const watch = () => fetch(`${b.url}/api/health/vigilancia`).then((r) => r.status, () => 'sin respuesta');
    const old = () => sql(b, `update system_marks set at = now() - interval '3 minutes' where name = 'worker'`);
    await until(async () => (await watch()) === 200, 'todo en orden', 20_000);
    // Con el worker vivo, la señal vuelve sola.
    await old();
    await until(async () => (await watch()) === 200, 'señal renovada', 20_000);
    bWorker.kill('SIGKILL');
    await new Promise((r) => bWorker.once('exit', r));
    await old();
    await new Promise((r) => setTimeout(r, 17_000));
    expect(await watch()).toBe(503);
    bApi.kill('SIGKILL');
    await new Promise((r) => bApi.once('exit', r));
    expect(await watch()).toBe('sin respuesta');
  });
});

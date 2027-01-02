import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import type { Config } from '../common/config.js';
import { StorageClient } from '../modules/files/storage.client.js';
import { DONE, loadExternal, toKeep, type External } from './externo.js';

/** Lo que no se puede volver a crear: los datos, quién entra y los adjuntos. Las sesiones abiertas no se copian. */
const ACCOUNTS = ['auth.users', 'auth.identities', 'auth.mfa_factors'];
const IV = 12;
const TAG = 16;

interface Index {
  at: string;
  counts: Record<string, number>;
  files: Array<{ id: string; sha256: string }>;
}
export interface Settings {
  databaseUrl: string;
  storageUrl: string;
  secretKey: string;
  key: Buffer;
  dir: string;
  keep: number;
  external: External | null;
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const need = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`Falta ${name}`);
    return v;
  };
  const key = need('COPIAS_CLAVE');
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error('COPIAS_CLAVE debe tener 64 cifras hexadecimales: openssl rand -hex 32');
  const keep = Number(env['COPIAS_A_CONSERVAR'] || 14);
  if (!Number.isInteger(keep) || keep < 1) throw new Error('COPIAS_A_CONSERVAR debe ser un número entero');
  return {
    databaseUrl: need('MIGRATION_DATABASE_URL'), storageUrl: need('STORAGE_URL').replace(/\/$/, ''), secretKey: need('AUTH_SECRET_KEY'),
    key: Buffer.from(key, 'hex'), dir: path.resolve(need('COPIAS_DIR')), keep, external: loadExternal(env),
  };
}

/** Todo queda cifrado antes de tocar el disco. Solo lleva el nombre definitivo cuando está completa. */
export async function backup(s: Settings): Promise<{ folder: string; files: number; tables: number; warning?: string }> {
  const at = new Date().toISOString();
  const name = `copia-${at.replace(/[-:]|\.\d+/g, '')}`;
  const partial = path.join(s.dir, `sin-terminar-${name}`);
  await mkdir(path.join(partial, 'archivos'), { recursive: true, mode: 0o700 });
  const client = new pg.Client({ connectionString: s.databaseUrl });
  await client.connect();
  try {
    // Una sola foto de la base de datos para los dos volcados y la lista de archivos.
    await client.query('begin isolation level repeatable read read only');
    const snapshot = (await client.query<{ id: string }>('select pg_export_snapshot() id')).rows[0]!.id;
    const counts = await count(client);
    const { rows } = await client.query<{ id: string }>(`select id from nexus.files where state = 'ready' order by id`);
    const common = ['--format=custom', '--no-owner', `--snapshot=${snapshot}`];
    await dump(s, [...common, '--schema=nexus', '--schema=nexus_migrations'], path.join(partial, 'datos'));
    await dump(s, [...common, '--data-only', ...ACCOUNTS.map((t) => `--table=${t}`)], path.join(partial, 'cuentas'));
    await client.query('commit');

    const storage = storageOf(s);
    const files: Index['files'] = [];
    for (const { id } of rows) {
      const res = await storage.get(id).catch(async (e: unknown) => {
        // Alguien pidió borrar sus datos mientras se copiaba.
        if ((await client.query(`select 1 from nexus.files where id = $1 and state = 'ready'`, [id])).rowCount) throw e;
        return null;
      });
      if (!res) continue;
      const hash = createHash('sha256');
      await encrypt(s.key, `archivos/${id}`, Readable.fromWeb(res.body as never), path.join(partial, 'archivos', id), hash);
      files.push({ id, sha256: hash.digest('hex') });
    }
    const index: Index = { at, counts, files };
    await encrypt(s.key, 'indice', Readable.from([JSON.stringify(index)]), path.join(partial, 'indice'));
    await rename(partial, path.join(s.dir, name));
    const here = (await readdir(s.dir)).filter((f) => DONE.test(f));
    const kept = toKeep(here, s.keep);
    for (const f of here) if (!kept.has(f)) await rm(path.join(s.dir, f), { recursive: true });
    // Con almacén externo, la copia no cuenta como hecha hasta que está allí: así salta el aviso.
    await s.external?.upload(path.join(s.dir, name));
    await client.query(`insert into nexus.system_marks (name, detail) values ('copia', $1) on conflict (name) do update set at = now(), detail = $1`, [
      { name, files: files.length },
    ]);
    // La copia ya está hecha: no poder borrar las antiguas no la estropea.
    const warning = await s.external?.prune(s.keep).then(() => undefined, (e: Error) => e.message);
    return { ...(warning ? { warning } : {}), folder: path.join(s.dir, name), files: files.length, tables: Object.keys(counts).length };
  } catch (e) {
    await rm(partial, { recursive: true, force: true });
    throw e;
  } finally {
    await client.end();
  }
}

/**
 * Solo sobre un entorno vacío, y después de comprobar la copia entera. Deja la
 * parada de emergencia puesta: lo aprobado en la copia pudo salir después de
 * hacerla, y saldría dos veces.
 */
export async function restore(s: Settings, folder: string, appPassword: string | undefined): Promise<{ at: string; files: number; cancelled: number }> {
  const index = JSON.parse((await text(decrypt(s.key, 'indice', path.join(folder, 'indice')))).toString()) as Index;
  for (const name of ['datos', 'cuentas']) await pipeline(decrypt(s.key, name, path.join(folder, name)), sink());
  for (const f of index.files) {
    const hash = createHash('sha256');
    await pipeline(decrypt(s.key, `archivos/${f.id}`, path.join(folder, 'archivos', f.id)), sink(hash));
    if (hash.digest('hex') !== f.sha256) throw new Error(`El archivo ${f.id} de la copia no coincide`);
  }

  const client = new pg.Client({ connectionString: s.databaseUrl });
  await client.connect();
  try {
    if ((await client.query(`select 1 from pg_namespace where nspname = 'nexus'`)).rowCount) throw new Error('Ese destino ya tiene datos de Nexus. Restaura en una base de datos vacía');
    if ((await client.query('select 1 from auth.users limit 1')).rowCount) throw new Error('Ese destino ya tiene usuarios. Restaura en un proyecto vacío');
    if (!(await client.query(`select 1 from pg_roles where rolname = 'nexus_app'`)).rowCount) await client.query('create role nexus_app nologin');
    if (appPassword) await client.query(`alter role nexus_app login password ${client.escapeLiteral(appPassword)}`);

    await undump(s, [], path.join(folder, 'datos'), 'datos');
    await undump(s, ['--data-only'], path.join(folder, 'cuentas'), 'cuentas');
    const counts = await count(client);
    const wrong = Object.entries(index.counts).filter(([t, n]) => counts[t] !== n).map(([t, n]) => `${t}: ${counts[t] ?? 0} de ${n}`);
    if (wrong.length) throw new Error(`Faltan filas después de restaurar (${wrong.join(', ')})`);

    const why = 'Copia restaurada: revisa qué salió después de hacerla antes de reanudar';
    await client.query('begin');
    await client.query('update nexus.system_flags set emergency_stop = true, reason = $1, changed_by = null, changed_at = now()', [why]);
    const { rowCount } = await client.query(`update nexus.action_proposals set state = 'cancelled', cancel_reason = $1 where state in ('pending', 'approved')`, [why]);
    await client.query('commit');

    const storage = storageOf(s);
    for (const f of index.files) await storage.put(f.id, await text(decrypt(s.key, `archivos/${f.id}`, path.join(folder, 'archivos', f.id))));
    return { at: index.at, files: index.files.length, cancelled: rowCount ?? 0 };
  } finally {
    await client.end();
  }
}

const storageOf = (s: Settings) => new StorageClient({ STORAGE_URL: s.storageUrl, AUTH_SECRET_KEY: s.secretKey } as Config);

async function count(client: pg.Client): Promise<Record<string, number>> {
  const { rows } = await client.query<{ name: string }>(
    `select format('%I.%I', schemaname, tablename) name from pg_tables where schemaname in ('nexus', 'nexus_migrations') order by 1`,
  );
  const out: Record<string, number> = {};
  for (const name of [...rows.map((r) => r.name), ...ACCOUNTS]) out[name] = Number((await client.query<{ n: string }>(`select count(*) n from ${name}`)).rows[0]!.n);
  return out;
}

/** La contraseña va en el entorno: en los argumentos la vería cualquiera que liste los procesos. */
function tool(command: string, args: string[], databaseUrl: string) {
  const u = new URL(databaseUrl);
  const child = spawn(command, args, {
    env: {
      ...process.env, PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
      PGDATABASE: u.pathname.slice(1), PGSSLMODE: u.searchParams.get('sslmode') ?? 'prefer',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', (d: Buffer) => (errors = (errors + d.toString()).slice(-2000)));
  const ended = new Promise<void>((resolve, reject) => {
    child.on('error', () => reject(new Error(`No se encuentra ${command}: instala las herramientas de PostgreSQL 17`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${command} falló: ${errors.trim()}`))));
  });
  ended.catch(() => {});
  return { child, ended };
}
async function dump(s: Settings, args: string[], file: string) {
  const { child, ended } = tool('pg_dump', args, s.databaseUrl);
  child.stdin.end();
  await Promise.all([encrypt(s.key, path.basename(file), child.stdout, file), ended]);
}
async function undump(s: Settings, args: string[], file: string, name: string) {
  const { child, ended } = tool('pg_restore', ['--no-owner', '--exit-on-error', '--single-transaction', `--dbname=${new URL(s.databaseUrl).pathname.slice(1)}`, ...args], s.databaseUrl);
  child.stdout.resume();
  // Si `pg_restore` se detiene, su motivo importa más que la tubería rota.
  const fed = pipeline(decrypt(s.key, name, file), child.stdin).catch((e: Error) => e);
  await ended;
  const problem = await fed;
  if (problem instanceof Error) throw problem;
}

/** AES-256-GCM. El nombre va en la firma: no se puede cambiar un archivo por otro. */
async function encrypt(key: Buffer, name: string, from: Readable, file: string, hash?: ReturnType<typeof createHash>) {
  const iv = randomBytes(IV);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(name));
  const out = fs.createWriteStream(file, { mode: 0o600 });
  out.write(iv);
  const seen = new Transform({
    transform(chunk: Buffer, _e, done) {
      hash?.update(chunk);
      done(null, chunk);
    },
  });
  const closing = new Transform({
    transform: (chunk: Buffer, _e, done) => done(null, chunk),
    flush(done) {
      this.push(cipher.getAuthTag());
      done();
    },
  });
  await pipeline(from, seen, cipher, closing, out);
}
/** Da error al final si la clave no es esa o alguien tocó el archivo. */
function decrypt(key: Buffer, name: string, file: string): Readable {
  return Readable.from(
    (async function* () {
      const { size } = await stat(file);
      const handle = await open(file);
      try {
        const edge = Buffer.alloc(IV + TAG);
        await handle.read(edge, 0, IV, 0);
        await handle.read(edge, IV, TAG, size - TAG);
        const decipher = createDecipheriv('aes-256-gcm', key, edge.subarray(0, IV)).setAAD(Buffer.from(name)).setAuthTag(edge.subarray(IV));
        if (size > IV + TAG) for await (const chunk of handle.createReadStream({ start: IV, end: size - TAG - 1, autoClose: false })) yield decipher.update(chunk as Buffer);
        try {
          yield decipher.final();
        } catch {
          throw new Error('La copia no se puede leer: la clave no es la suya o está dañada');
        }
      } finally {
        await handle.close();
      }
    })(),
    { objectMode: false },
  );
}
const sink = (hash?: ReturnType<typeof createHash>) =>
  new Writable({
    write(chunk: Buffer, _e, done) {
      hash?.update(chunk);
      done();
    },
  });
async function text(from: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of from) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Role } from '@nexus/contracts';
import { importJWK, SignJWT, type JWK } from 'jose';
import pg from 'pg';
import { configureApi } from '../src/api.app.js';
import { ApiModule } from '../src/api.module.js';

export const ORIGIN = 'http://localhost:3000';

export interface Person {
  id: string;
  authId: string;
  role: Role;
}

/** Conexión con el mismo usuario restringido que usa la aplicación. */
export function appPool() {
  return new pg.Pool({ connectionString: process.env['DATABASE_URL'], options: '-c search_path=nexus', max: 60 });
}

export async function startApi() {
  const module = await Test.createTestingModule({ imports: [ApiModule] }).compile();
  const app = module.createNestApplication<NestExpressApplication>({ logger: false });
  configureApi(app);
  await app.listen(0, '127.0.0.1');
  return { app, url: await app.getUrl() };
}

export async function createPerson(db: pg.Pool, role: Role, opts: { mfa?: boolean } = {}): Promise<Person> {
  const id = randomUUID();
  const authId = randomUUID();
  await db.query(
    `insert into users (id, auth_user_id, email, name, role, status, mfa_enrolled) values ($1, $2, $3, $4, $5, 'active', $6)`,
    [id, authId, `${id}@pruebas.local`, `Persona ${role}`, role, opts.mfa ?? false],
  );
  return { id, authId, role };
}

/** Testigo firmado con la clave local del servidor de identidad. */
export async function token(person: Person, aal: 'aal1' | 'aal2' = 'aal2', over: { expired?: boolean; issuer?: string } = {}) {
  const jwk = (JSON.parse(process.env['AUTH_JWT_KEYS']!) as JWK[])[0]!;
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ aal, role: 'authenticated' })
    .setProtectedHeader({ alg: 'ES256', kid: jwk.kid! })
    .setSubject(person.authId)
    .setIssuer(over.issuer ?? process.env['AUTH_URL']!)
    .setAudience('authenticated')
    .setIssuedAt(now - 3600)
    .setExpirationTime(over.expired ? now - 60 : now + 600)
    .sign(await importJWK({ ...jwk, key_ops: ['sign'] }, 'ES256'));
}

/** Navegador mínimo: guarda cookies y manda el origen. */
export class Client {
  readonly cookies = new Map<string, string>();
  constructor(private readonly url: string, accessToken?: string) {
    if (accessToken) this.cookies.set('nexus_at', accessToken);
  }

  /** Solo el resultado: para respuestas que no terminan. */
  async status(path: string): Promise<number> {
    const stop = new AbortController();
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(`${this.url}/api${path}`, { headers: { cookie }, signal: stop.signal });
    stop.abort();
    return res.status;
  }

  async call<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${this.url}/api${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.getSetCookie();
    for (const c of set) {
      const [pair] = c.split(';');
      const i = pair!.indexOf('=');
      const value = pair!.slice(i + 1);
      if (value) this.cookies.set(pair!.slice(0, i), value);
      else this.cookies.delete(pair!.slice(0, i));
    }
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T, setCookie: set, headers: res.headers };
  }
}

export async function until(check: () => Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const limit = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > limit) throw new Error(`No ocurrió a tiempo: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

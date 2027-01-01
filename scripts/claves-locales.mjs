// Genera claves aleatorias para los servicios locales en infra/.env.
// Nada de esto sirve para producción.
// El ensayo de copias pide otro archivo y otros puertos: claves-locales.mjs archivo desfase
import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const [other, offset = '0'] = process.argv.slice(2);
const file = other ?? fileURLToPath(new URL('../infra/.env', import.meta.url));
const port = (base) => base + Number(offset);
if (fs.existsSync(file)) {
  console.log(file + ' ya existe: no se toca.');
  process.exit(0);
}

const kid = randomUUID();
const { privateKey } = await generateKeyPair('ES256', { extractable: true });
const jwk = { ...(await exportJWK(privateKey)), kid, alg: 'ES256', use: 'sig', key_ops: ['sign', 'verify'] };
const service = await new SignJWT({ role: 'service_role' })
  .setProtectedHeader({ alg: 'ES256', kid })
  .setIssuer(`http://localhost:${port(9999)}`)
  .setIssuedAt()
  .setExpirationTime('365d')
  .sign(privateKey);
const secret = () => randomBytes(24).toString('hex');
const pg = secret();
const app = secret();

fs.writeFileSync(
  file,
  `PG_PASSWORD=${pg}
AUTH_JWT_SECRET=${secret()}
AUTH_JWT_KEYS='${JSON.stringify([jwk])}'
PG_PORT=${port(54329)}
REDIS_PORT=${port(63790)}
AUTH_PORT=${port(9999)}
STORAGE_PORT=${port(5000)}

NODE_ENV=development
MIGRATION_DATABASE_URL=postgres://postgres:${pg}@127.0.0.1:${port(54329)}/nexus
APP_DB_PASSWORD=${app}
DATABASE_URL=postgres://nexus_app:${app}@127.0.0.1:${port(54329)}/nexus
REDIS_URL=redis://127.0.0.1:${port(63790)}/0
AUTH_URL=http://localhost:${port(9999)}
STORAGE_URL=http://localhost:${port(5000)}
AUTH_SECRET_KEY=${service}
WEB_ORIGIN=http://localhost:3000
PORT=4000
COPIAS_DIR=copias
COPIAS_CLAVE=${randomBytes(32).toString('hex')}
`,
  { mode: 0o600 },
);
console.log('Creado ' + file);

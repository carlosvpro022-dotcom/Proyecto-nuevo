import 'reflect-metadata';
import fs from 'node:fs';

const file = new URL('../../../infra/.env', import.meta.url);
if (fs.existsSync(file)) process.loadEnvFile(file);

function withPath(url: string | undefined, pathname: string): string {
  if (!url) throw new Error('Faltan los servicios: npm run claves:local && npm run servicios');
  const u = new URL(url);
  u.pathname = pathname;
  return u.toString();
}

// Nunca la base de datos de desarrollo.
if (process.env['NODE_ENV'] !== 'test' || !process.env['TEST_READY']) {
  process.env['ADMIN_DATABASE_URL'] = process.env['MIGRATION_DATABASE_URL'];
  process.env['MIGRATION_DATABASE_URL'] = withPath(process.env['MIGRATION_DATABASE_URL'], '/nexus_test');
  process.env['DATABASE_URL'] = withPath(process.env['DATABASE_URL'], '/nexus_test');
  process.env['REDIS_URL'] = withPath(process.env['REDIS_URL'], '/1');
  process.env['NODE_ENV'] = 'test';
  process.env['TEST_READY'] = '1';
}

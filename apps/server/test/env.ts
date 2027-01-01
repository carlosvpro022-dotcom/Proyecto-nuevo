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
  // Una Meta de mentira: ninguna prueba puede llegar a la real.
  process.env['META_GRAPH_URL'] = 'http://127.0.0.1:4555';
  process.env['WHATSAPP_ACCESS_TOKEN'] = 'credencial-de-prueba-1234567890';
  process.env['WHATSAPP_PHONE_NUMBER_ID'] = '111';
  process.env['WHATSAPP_BUSINESS_ACCOUNT_ID'] = '222';
  process.env['FACEBOOK_PAGE_ACCESS_TOKEN'] = 'credencial-de-pagina-1234567890';
  process.env['FACEBOOK_PAGE_ID'] = '444';
  process.env['META_ADS_ACCESS_TOKEN'] = 'credencial-de-anuncios-1234567890';
  process.env['META_AD_ACCOUNT_ID'] = '555';
  // Un Anthropic de mentira: ninguna prueba gasta dinero.
  process.env['ANTHROPIC_URL'] = 'http://127.0.0.1:4557';
  process.env['ANTHROPIC_API_KEY'] = 'credencial-de-ia-de-prueba-123';
  process.env['META_APP_ID'] = '999';
  process.env['META_APP_SECRET'] = 'secreto-de-prueba';
  process.env['META_VERIFY_TOKEN'] = 'verificacion-de-prueba';
  process.env['NODE_ENV'] = 'test';
  process.env['TEST_READY'] = '1';
}

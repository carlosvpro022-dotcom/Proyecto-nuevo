import fs from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

// `npm run e2e` necesita `npm run servicios` y `npm run build`.
if (fs.existsSync('infra/.env')) process.loadEnvFile('infra/.env');

function at(url: string | undefined, pathname: string): string {
  if (!url) throw new Error('Faltan las claves: npm run claves:local');
  const u = new URL(url);
  u.pathname = pathname;
  return u.toString();
}

const PORT = 4100;
const WEB = 'http://localhost:3100';
const env = {
  ...(process.env as Record<string, string>),
  ADMIN_DATABASE_URL: process.env['MIGRATION_DATABASE_URL'] ?? '',
  MIGRATION_DATABASE_URL: at(process.env['MIGRATION_DATABASE_URL'], '/nexus_e2e'),
  DATABASE_URL: at(process.env['DATABASE_URL'], '/nexus_e2e'),
  REDIS_URL: at(process.env['REDIS_URL'], '/2'),
  WEB_ORIGIN: WEB,
  PORT: String(PORT),
  API_URL: `http://localhost:${PORT}`,
  NODE_ENV: 'development',
  // La Meta de mentira la levanta la propia prueba.
  META_GRAPH_URL: 'http://127.0.0.1:4556',
  WHATSAPP_ACCESS_TOKEN: 'credencial-de-prueba-1234567890',
  WHATSAPP_PHONE_NUMBER_ID: '111',
  WHATSAPP_BUSINESS_ACCOUNT_ID: '222',
  FACEBOOK_PAGE_ACCESS_TOKEN: 'credencial-de-pagina-1234567890',
  FACEBOOK_PAGE_ID: '444',
  META_ADS_ACCESS_TOKEN: 'credencial-de-anuncios-1234567890',
  META_AD_ACCOUNT_ID: '555',
  ANTHROPIC_URL: 'http://127.0.0.1:4558',
  ANTHROPIC_API_KEY: 'credencial-de-ia-de-prueba-123',
  META_APP_ID: '999',
  META_APP_SECRET: 'secreto-de-prueba',
  META_VERIFY_TOKEN: 'verificacion-de-prueba',
};

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  workers: 1,
  forbidOnly: !!process.env['CI'],
  metadata: { env },
  use: { baseURL: WEB, locale: 'es-ES' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], channel: 'chromium' } }],
  webServer: [
    {
      command: 'node e2e/preparar.mjs && node apps/server/dist/main.api.js',
      url: `http://localhost:${PORT}/api/health`,
      env,
    },
    { command: 'node apps/server/dist/main.worker.js', wait: { stdout: /Worker en marcha/ }, env },
    { command: 'npm run start -w @nexus/web -- -p 3100', url: `${WEB}/entrar`, env: { ...env, NODE_ENV: 'production' } },
  ],
});

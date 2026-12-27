import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const { chromium } = createRequire(join(process.cwd(), 'x.js'))('playwright');
const datos = join(process.env.APPDATA, 'NexusRemote');
console.log('antes  ', readdirSync(datos).join(' '));
const p = spawn(process.argv[2], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9222' } });
let b; for (let i = 0; i < 100 && !b; i++) { try { b = await chromium.connectOverCDP('http://127.0.0.1:9222'); } catch { await new Promise((r) => setTimeout(r, 300)); } }
const app = b.contexts()[0].pages()[0]; app.setDefaultTimeout(15000);
await app.locator('.nav__item').first().waitFor();
const ver = async (s) => { await app.locator('.nav__item', { hasText: s }).click(); await new Promise((r) => setTimeout(r, 800)); return (await app.locator('main').innerText()).replace(/\s+/g, ' '); };
const d = await ver('Mis dispositivos'); const h = await ver('Historial');
console.log('DISPOSITIVOS', d.slice(0, 500)); console.log('HISTORIAL', h.slice(0, 500));
console.log('despues', readdirSync(datos).join(' '));
const bien = /Revocar/.test(d) && !/Todavia no se ha atendido/.test(h) && readdirSync(datos).some((f) => f.endsWith('.v1'));
console.log(bien ? 'MIGRA BIEN' : 'MIGRA MAL'); p.kill(); process.exit(bien ? 0 : 1);

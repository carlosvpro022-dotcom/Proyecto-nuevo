import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
const RAIZ = resolve(import.meta.dirname, '..'); const { UDID } = process.env;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const js = await (await import('node:fs/promises')).readFile(join(RAIZ, 'scripts/prueba-toque.js'), 'utf8');
const pagina = () => `<!DOCTYPE html><meta name=viewport content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover"><style>body{margin:0;background:#000}video,#capa{position:fixed;inset:0;width:100%;height:100%}#capa{z-index:1;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}#teclado{position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px}#abrir{position:fixed;z-index:3;top:150px;left:20px;width:120px;height:60px}#cursor{display:none}</style>
<video></video><div id=capa></div><div id=cursor></div><textarea id=teclado></textarea><button id=abrir>teclado</button><script>${js}</script>`;
let orden = ''; let hecho = null; let ultimo = {};
const servidor = createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x'); const leer = async () => { let t = ''; for await (const d of q) t += d; return t; };
  if (u.pathname === '/orden') { const o = orden; orden = ''; return r.end(o); }
  if (u.pathname === '/hecho') { hecho?.(await leer()); return r.writeHead(204).end(); }
  if (u.pathname === '/dicho') { ultimo = JSON.parse(await leer()); return r.writeHead(204).end(); }
  if (u.pathname !== '/') return r.writeHead(404).end();
  r.writeHead(200, { 'content-type': 'text/html' }).end(pagina(u.searchParams.get('v')));
});
await new Promise((r) => servidor.listen(8088, '127.0.0.1', r));
const mandar = (o) => new Promise((bien, mal) => { const t = setTimeout(() => mal(new Error('el dedo no contesta a ' + o)), 90_000); hecho = (d) => { clearTimeout(t); bien(d); }; orden = o; });
const dedo = spawn('xcodebuild', ['test-without-building', '-project', 'Dedo.xcodeproj', '-scheme', 'Dedo', '-destination', `id=${UDID}`, '-derivedDataPath', 'dd'], { cwd: join(RAIZ, 'ui'), stdio: ['ignore', 'pipe', 'pipe'] });
for (const f of [dedo.stdout, dedo.stderr]) f.on('data', (d) => { for (const l of String(d).split('\n')) if (/error|failed|Failing/i.test(l)) console.log('DEDO', l.slice(0, 300)); });
const abrir = async (u) => { for (let i = 0; i < 5; i += 1) { try { return execFileSync('xcrun', ['simctl', 'openurl', UDID, u], { stdio: 'pipe' }); } catch { await esperar(5000); } } throw new Error('Safari no abre'); };
const ver = async (n) => { await esperar(900); console.log(`${n.padEnd(22)} ${await mandar('teclado')} ${JSON.stringify(ultimo)}`); };
try {
  const ir = async (v) => { await abrir(`http://127.0.0.1:8088/?v=${v}`); for (let i = 0; i < 60 && ultimo.v !== v; i += 1) await esperar(1000); console.log(`=== ${v}`); };
  await ir('toques'); await ver('abierta'); await mandar('teclado'); await esperar(3000);
  await mandar('tocar 200 500'); await ver('toque 1');
  await mandar('tocar 200 500'); await ver('toque 2');
  await mandar('tocar 200 500'); await ver('toque 3');
  await mandar('fuera'); await esperar(1500); await mandar('dentro'); await ver('vuelta');
  await mandar('tocar 200 500'); await ver('toque al volver');
  await ir('pellizco'); await mandar('pellizco'); await ver('pellizco sin tocar');
  await mandar('tocar 200 500'); await ver('toque');
  await mandar('pellizco'); await ver('otro pellizco');
  await ir('teclado'); await mandar('tocar 80 250'); await ver('abrir teclado');
  await mandar('tocar 200 400'); await ver('toque con teclado'); await mandar('tocar 200 350'); await ver('otro con teclado');
} finally { orden = 'fin'; await esperar(1000); dedo.kill(); servidor.close(); }
process.exit(0);

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
const RAIZ = resolve(import.meta.dirname, '..'); const { UDID } = process.env;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const pagina = (v) => `<!DOCTYPE html><meta name=viewport content="width=device-width,initial-scale=1"><style>body{margin:0}#capa{position:fixed;inset:0;background:#246}textarea,#caja{position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px}#menu{position:fixed;top:150px;left:20px;width:120px;height:60px}</style>
<div id=capa></div><textarea id=t></textarea><textarea id=n inputmode=none></textarea><div id=caja tabindex=-1></div><button id=menu>menu</button><script>
const q=(s)=>document.querySelector(s);let toques=0;const ap=[];
const op={capture:true,passive:false};
for(const t of ['touchstart','touchmove','touchend'])addEventListener(t,e=>{if(e.target.id!=='capa')return;e.preventDefault();if(t!=='touchend')return;toques++;
 const f=(s)=>q(s).focus({preventScroll:true});const a=document.activeElement;
 switch('${v}'){case 'n':f('#n');break;case 'n-suelta':f('#n');q('#n').blur();break;case 'caja':f('#caja');break;case 't-suelta':f('#t');q('#t').blur();break;case 'ventana':window.focus();break;
 case 'n-tarde':f('#n');setTimeout(()=>q('#n').blur(),300);break}},op);
q('#menu').addEventListener('click',()=>ap.push('click'));q('#menu').addEventListener('mousedown',e=>e.preventDefault());
for(const t of ['focus','blur'])addEventListener(t,e=>{if(e.target===window)ap.push('ventana '+t)});
setInterval(()=>fetch('/dicho',{method:'POST',body:JSON.stringify({v:'${v}',foco:document.hasFocus(),activo:document.activeElement.id,toques,alto:innerHeight,visible:Math.round(visualViewport.height),ap})}),250);</script>`;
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
  for (const v of ['nada', 'n', 'n-suelta', 'n-tarde', 'caja', 't-suelta', 'ventana']) {
    await abrir(`http://127.0.0.1:8088/?v=${v}`);
    for (let i = 0; i < 90 && ultimo.v !== v; i += 1) await esperar(1000);
    console.log(`=== ${v}`); await ver('abierta');
    await mandar('tocar 200 500'); await ver('tocada');
    await mandar('tocar 200 500'); await ver('tocada otra vez');
    await mandar('fuera'); await esperar(1500); await mandar('dentro'); await ver('vuelta');
    await mandar('tocar 200 500'); await ver('tocada al volver');
    if (v === 'nada') { await mandar('tocar 80 250'); await ver('menu'); await mandar('fuera'); await esperar(1500); await mandar('dentro'); await ver('vuelta tras menu'); }
  }
} finally { orden = 'fin'; await esperar(1000); dedo.kill(); servidor.close(); }
process.exit(0);

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'sitio', process.argv[2]);
const { UDID } = process.env;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
let ultimo = {};
const ESPIA = `<script>
const apuntes=[];let toque=null;
addEventListener('pointerdown',e=>{toque={x:e.clientX,y:e.clientY,sx:e.screenX,sy:e.screenY,n:(toque?.n??0)+1,id:e.target.id}},true);
addEventListener('error',e=>apuntes.push('error '+e.message));addEventListener('unhandledrejection',e=>apuntes.push('rechazo '+e.reason));
for(const t of ['focusin','focusout'])addEventListener(t,e=>apuntes.push(t+' '+e.target.id),true);
const jugar=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){const p=jugar.call(this);p.then(()=>apuntes.push('play ok '+this.id),e=>apuntes.push('play mal '+this.id+' '+e));return p};
setInterval(async()=>{const c=(s)=>{const e=document.querySelector(s);if(!e||!e.offsetWidth)return null;const r=e.getBoundingClientRect();return[r.x+r.width/2,r.y+r.height/2]};
const a=document.querySelector('#altavoz');let pistas=[];try{pistas=(await nexus.diagnostico()).pistas.filter(p=>p.type==='inbound-rtp').map(({kind,packetsReceived,bytesReceived,totalAudioEnergy,totalSamplesReceived,concealedSamples,framesDecoded})=>({kind,packetsReceived,bytesReceived,totalAudioEnergy,totalSamplesReceived,concealedSamples,framesDecoded}))}catch(e){pistas=[String(e)]}
fetch('/dicho',{method:'POST',body:JSON.stringify({toque,alto:innerHeight,visible:visualViewport.height,arriba:visualViewport.offsetTop,foco:document.activeElement?.id,viva:window.nexus?.pantallaViva,
altavoz:a&&{pausado:a.paused,listo:a.readyState,t:a.currentTime,mudo:a.muted,vol:a.volume,pistas:a.srcObject?.getAudioTracks().map(t=>[t.readyState,t.muted,t.enabled])},
modo:navigator.audioSession?.type,estadoAudio:navigator.audioSession?.state,aviso:document.querySelector('#aviso-texto')?.textContent,pasos:window.nexus?.pasos.slice(-2),pistas,apuntes,
sitios:Object.fromEntries(['#ver-teclado','#copiar-pegar','#oir','#capa','h1'].map(s=>[s,c(s)]))})})},400);
</script>`;
let orden = ''; let hecho = null;
const servidor = createServer(async (q, r) => {
  const ruta = q.url.split('?')[0];
  if (ruta === '/orden') { const o = orden; orden = ''; return r.writeHead(200).end(o); }
  if (ruta === '/hecho') { let t = ''; for await (const d of q) t += d; hecho?.(t); return r.writeHead(204).end(); }
  if (ruta === '/dicho') { let t = ''; for await (const d of q) t += d; ultimo = { ...JSON.parse(t), hora: Date.now() }; return r.writeHead(204).end(); }
  try {
    let c = await readFile(join(DIST, ruta === '/' ? 'index.html' : ruta));
    if (ruta === '/') c = String(c).replace('<head>', '<head>' + ESPIA);
    r.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript' }[extname(ruta) || '.html'] }).end(c);
  } catch { r.writeHead(404).end(); }
});
await new Promise((r) => servidor.listen(8088, '127.0.0.1', r));
const host = spawn(join(RAIZ, 'target/debug/examples/host_de_pruebas'), [], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, RUST_LOG: 'info' } });
const dicho = []; let resto = '';
host.stdout.on('data', (d) => { const l = (resto + d).split('\n'); resto = l.pop(); dicho.push(...l); l.filter((x) => !x.startsWith('ENTRADA')).forEach((x) => console.log('HOST', x)); });
const aviso = async (t, s = 60) => { for (let i = 0; i < s * 10; i += 1) { const l = dicho.find((x) => x.startsWith(t)); if (l) return l.slice(t.length).trim(); await esperar(100); } throw new Error(`sin ${t}`); };
const mandar = (o) => new Promise((bien, mal) => { const t = setTimeout(() => mal(new Error('el dedo no contesta a ' + o)), 90_000); hecho = (d) => { clearTimeout(t); bien(d); }; orden = o; });
const dedo = spawn('xcodebuild', ['test-without-building', '-project', 'Dedo.xcodeproj', '-scheme', 'Dedo', '-destination', `id=${UDID}`, '-derivedDataPath', 'dd'], { cwd: join(RAIZ, 'ui'), stdio: ['ignore', 'pipe', 'pipe'] });
for (const f of [dedo.stdout, dedo.stderr]) f.on('data', (d) => { for (const l of String(d).split('\n')) if (/error|failed|Failing/i.test(l)) console.log('DEDO', l.slice(0, 300)); });
const abrir = async (u) => { for (let i = 0; i < 5; i += 1) { try { return execFileSync('xcrun', ['simctl', 'openurl', UDID, u], { stdio: 'pipe' }); } catch { console.log('Safari no abre todavia'); await esperar(5000); } } throw new Error('Safari no abre'); };
let dx = 0; let dy = 0;
const tocarEn = (x, y) => mandar(`tocar ${Math.round(x)} ${Math.round(y)}`);
const ver = async (n, ms = 1500) => { await esperar(ms); const t = await mandar('teclado'); const { sitios, pistas, apuntes, ...e } = ultimo; console.log(`--- ${n}: ${t}\n`, JSON.stringify(e), '\n', JSON.stringify(pistas), '\n', JSON.stringify(apuntes)); };
const tocar = async (s) => { const p = ultimo.sitios?.[s]; if (!p) { console.log('no se ve', s); return; } await tocarEn(p[0] + dx, p[1] + dy); console.log('toque', s, p); };
try {
  await aviso('{');
  host.stdin.write('emparejar desatendido\n');
  const enlace = `http://127.0.0.1:8088/${new URL(await aviso('ENLACE')).hash}`;
  await abrir('http://127.0.0.1:8088/');
  for (let i = 0; i < 60 && !ultimo.hora; i += 1) await esperar(1000);
  await ver('abierta');
  // Un toque para saber donde empieza la pagina en la pantalla.
  await tocarEn(200, 500); await esperar(1000);
  if (ultimo.toque) { dx = 200 - ultimo.toque.x; dy = 500 - ultimo.toque.y; }
  console.log('desplazamiento', dx, dy);
  await abrir(enlace);
  host.stdin.write(`autorizar ${(await aviso('PIDE')).split(' ')[1]}\n`);
  for (let i = 0; i < 40 && !ultimo.viva; i += 1) await esperar(500);
  await ver('viendo', 3000);
  await tocar('#ver-teclado'); await ver('teclado-1');
  console.log('ocultar:', await mandar('ocultar')); await ver('ocultado');
  await tocar('#ver-teclado'); await ver('tras-ocultar-1');
  await tocar('#ver-teclado'); await ver('tras-ocultar-2');
  await mandar('fuera'); await esperar(3000); await mandar('dentro'); await ver('vuelta', 3000);
  await tocar('#ver-teclado'); await ver('tras-volver-1');
  await tocar('#ver-teclado'); await ver('tras-volver-2');
  host.stdin.write('sonido suena\n');
  await tocar('#copiar-pegar'); await ver('menu', 1000);
  await tocar('#oir'); await ver('sonido-1', 1500); await ver('sonido-2', 3000);
  await tocar('#ver-teclado'); await ver('teclado-con-sonido');
  await tocar('#ver-teclado'); await ver('teclado-cerrado-2');
  await tocar('#capa'); await esperar(500);
  await tocar('#ver-teclado'); await ver('teclado-tras-tocar');
  await tocar('#copiar-pegar'); await ver('menu-con-teclado', 1000);
  await tocar('#oir'); await ver('sonido-apagado');
  await tocar('#ver-teclado'); await ver('teclado-final-a');
  await tocar('#ver-teclado'); await ver('teclado-final-b');
} finally { orden = 'fin'; await esperar(1500); dedo.kill(); host.kill(); servidor.close(); }
process.exit(0);

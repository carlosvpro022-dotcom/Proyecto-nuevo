// La parte de `verificar-raton.sh` que corre dentro de la red aparte.
//
// El host de pruebas escribe cada orden que aplica. Las posiciones que se mandan no se
// repiten, así que al leer una se sabe cuándo se movió el ratón de verdad.

import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'apps/web-client/dist');
const require = createRequire(import.meta.url);
const chromium = (() => {
  for (const sitio of ['playwright', '/opt/node22/lib/node_modules/playwright']) {
    try { return require(sitio).chromium; } catch { /* el siguiente */ }
  }
  throw new Error('no se encontro Playwright');
})();

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const fallos = [];
const comprobar = (bien, texto) => {
  console.log(`  ${bien ? 'ok  ' : 'MAL '} ${texto}`);
  if (!bien) fallos.push(texto);
};

const servidor = createServer(async (peticion, respuesta) => {
  const ruta = (peticion.url ?? '/').split('?')[0];
  try {
    const cuerpo = await readFile(join(DIST, ruta === '/' ? 'index.html' : ruta));
    const tipo = { '.html': 'text/html', '.js': 'text/javascript' }[extname(ruta) || '.html'];
    respuesta.writeHead(200, { 'content-type': tipo ?? 'application/octet-stream' }).end(cuerpo);
  } catch {
    respuesta.writeHead(404).end();
  }
});
await new Promise((r) => servidor.listen(0, '127.0.0.1', r));

const host = spawn(join(RAIZ, 'target/debug/examples/host_de_pruebas'), [], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, RUST_LOG: 'error' },
});
const dicho = [];
/** Lo que aplica el PC, con la hora a la que llega. */
const aplicado = [];
let resto = '';
host.stdout.on('data', (d) => {
  const lineas = (resto + d).split('\n');
  resto = lineas.pop();
  for (const linea of lineas) {
    dicho.push(linea);
    if (linea.startsWith('ENTRADA')) aplicado.push({ hora: performance.now(), linea });
  }
});
const aviso = async (tipo) => {
  for (let i = 0; i < 300; i += 1) {
    const linea = dicho.find((l) => l.startsWith(tipo));
    if (linea) return linea.slice(tipo.length).trim();
    await esperar(100);
  }
  throw new Error(`el host no dijo ${tipo}`);
};
/** La posicion a la que mueve una orden, o nada si no es un movimiento. */
const posicion = ({ linea }) => {
  const m = /Move\w*\s*\{\s*x:\s*(-?\d+),\s*y:\s*(-?\d+)/.exec(linea);
  return m && `${m[1]},${m[2]}`;
};

const navegador = await chromium.launch({
  args: ['--no-sandbox'],
  ...(process.env.NEXUS_NAVEGADOR ? { executablePath: process.env.NEXUS_NAVEGADOR } : {}),
});
try {
  await aviso('{');
  const page = await navegador.newPage({ viewport: { width: 1280, height: 800 } });
  host.stdin.write('emparejar\n');
  await page.goto(`http://127.0.0.1:${servidor.address().port}/${new URL(await aviso('ENLACE')).hash}`);
  host.stdin.write(`autorizar ${(await aviso('PIDE')).split(' ')[1]}\n`);
  await aviso('LLAMA');
  host.stdin.write('aceptar\n');
  await page.waitForFunction(() => document.querySelector('video').videoWidth > 0, null, { timeout: 20_000 });
  const caja = await page.evaluate(() => {
    const video = document.querySelector('video');
    const c = video.getBoundingClientRect();
    const escala = Math.min(c.width / video.videoWidth, c.height / video.videoHeight);
    const [w, h] = [video.videoWidth * escala, video.videoHeight * escala];
    return { x: c.left + (c.width - w) / 2, y: c.top + (c.height - h) / 2, w, h };
  });

  execFileSync('iptables', ['-A', 'INPUT', '-p', 'udp',
    '-m', 'statistic', '--mode', 'random', '--probability', '0.1', '-j', 'DROP']);

  /** Mueve el raton sin parar y mira con que regularidad se mueve en el PC. */
  const seguir = async (segundos) => {
    aplicado.length = 0;
    const desde = performance.now();
    for (let i = 0; performance.now() - desde < segundos * 1000; i += 1) {
      // Un circulo que se va abriendo: ninguna posicion se repite seguida.
      const [a, r] = [i / 25, 0.2 + (i % 500) / 2_500];
      await page.mouse.move(
        caja.x + caja.w * (0.5 + r * Math.cos(a)), caja.y + caja.h * (0.5 + r * Math.sin(a)));
      await esperar(12);
    }
    const hasta = performance.now();
    const horas = aplicado.filter((a) => posicion(a) && a.hora < hasta).map((a) => a.hora);
    const pausas = horas.slice(1).map((h, i) => h - horas[i]).sort((a, b) => b - a);
    return {
      movimientos: horas.length,
      atascado: pausas.filter((p) => p > 100).reduce((a, b) => a + b, 0) / (hasta - desde),
      mayor: Math.round(pausas[0]),
    };
  };
  const { canalPuntero } = await page.evaluate(() => globalThis.nexus.diagnostico());
  comprobar(canalPuntero === 'open, repite 0', `los movimientos van por su canal (${canalPuntero})`);
  console.log('Se mueve el raton sin parar, y se pierde uno de cada diez paquetes');
  const v = await seguir(12);
  console.log(`       ${v.movimientos} movimientos, ${v.mayor} ms la pausa mas larga`);
  comprobar(v.movimientos > 200, 'el raton del PC sigue a la mano');
  comprobar(v.atascado < 0.05, `parado mas de 100 ms el ${Math.round(v.atascado * 100)} % del tiempo`);

  console.log('Clics en sitios distintos, llegando a cada uno sin pausa');
  const n = 40;
  let [bien, tarda] = [0, 0];
  for (let i = 0; i < n; i += 1) {
    aplicado.length = 0;
    const [x, y] = [0.1 + 0.8 * Math.random(), 0.1 + 0.8 * Math.random()];
    await page.mouse.move(caja.x + caja.w * x, caja.y + caja.h * y, { steps: 6 });
    await page.mouse.down();
    await page.mouse.up();
    const desde = performance.now();
    while (!aplicado.some((a) => a.linea.includes('Up')) && performance.now() - desde < 15_000) await esperar(5);
    tarda = Math.max(tarda, performance.now() - desde);
    const pulsa = aplicado.findIndex((a) => a.linea.includes('Down'));
    const previa = posicion(aplicado[pulsa - 1] ?? { linea: '' })?.split(',').map(Number);
    // La pantalla de prueba es de 1280x720.
    if (previa && Math.abs(previa[0] - x * 1279) <= 2 && Math.abs(previa[1] - y * 719) <= 2) {
      bien += 1;
    } else {
      console.log(`       era en ${Math.round(x * 1279)},${Math.round(y * 719)}:`, aplicado.map((a) => a.linea));
    }
  }
  comprobar(bien === n, `${bien} de ${n} clics caen en su sitio (el que mas, en ${Math.round(tarda)} ms)`);
} finally {
  await navegador.close();
  servidor.close();
  host.kill('SIGKILL');
}
if (fallos.length) process.exit(1);
console.log('\nEl raton no se atasca aunque se pierdan paquetes.');

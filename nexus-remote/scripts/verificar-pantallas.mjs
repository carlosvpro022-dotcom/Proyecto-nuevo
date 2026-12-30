// Comprueba en Chromium que se puede ver cada pantalla del PC, y que quitar o poner una
// durante la sesión no la estropea.
//
// Las pantallas del host de pruebas miden distinto (1280x720 y 800x600), así que el
// tamaño del vídeo dice cuál llega. La segunda está a la derecha de la primera.
//
// Uso: node scripts/verificar-pantallas.mjs [carpeta para las capturas]

import { spawn } from 'node:child_process';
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

/** Si la pagina ya es otra version: la misma, con el programa en otro archivo. */
let actualizada = false;
const servidor = createServer(async (peticion, respuesta) => {
  const ruta = (peticion.url ?? '/').split('?')[0];
  try {
    const programa = /index-[\w-]+\.js/.exec(await readFile(join(DIST, 'index.html'), 'utf8'))[0];
    let cuerpo = await readFile(join(DIST, ruta === '/' ? 'index.html' : ruta.replace('index-otra.js', programa)));
    if (ruta === '/' && actualizada) cuerpo = String(cuerpo).replace(programa, 'index-otra.js');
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
/** Espera a que algo se cumpla y dice cuanto tardo, o nada si no llego a pasar. */
const hasta = async (mirar, tope = 10_000) => {
  const desde = performance.now();
  while (performance.now() - desde < tope) {
    if (await mirar()) return Math.round(performance.now() - desde);
    await esperar(50);
  }
  return null;
};

const navegador = await chromium.launch({
  args: ['--no-sandbox'],
  ...(process.env.NEXUS_NAVEGADOR ? { executablePath: process.env.NEXUS_NAVEGADOR } : {}),
});
try {
  await aviso('{');
  const contexto = await navegador.newContext({
    viewport: { width: 390, height: 750 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true,
  });
  const page = await contexto.newPage();
  const errores = [];
  page.on('pageerror', (e) => errores.push(String(e)));
  host.stdin.write('emparejar desatendido\n');
  await page.goto(`http://127.0.0.1:${servidor.address().port}/${new URL(await aviso('ENLACE')).hash}`);
  host.stdin.write(`autorizar ${(await aviso('PIDE')).split(' ')[1]}\n`);

  const boton = page.locator('#otra-pantalla');
  const estado = () => page.evaluate(() => {
    const video = document.querySelector('video');
    const b = document.querySelector('#otra-pantalla');
    return {
      ancho: globalThis.nexus.pantallaViva ? video.videoWidth : 0,
      boton: b.hidden ? '' : b.textContent,
      ampliada: video.style.width !== '',
    };
  });
  const se_ve = (ancho, texto, tope) => hasta(async () => {
    const e = await estado().catch(() => ({}));
    return e.ancho === ancho && e.boton === texto;
  }, tope);
  const capturas = process.argv[2];
  const capturar = async (nombre) => {
    if (capturas) await page.screenshot({ path: join(capturas, `${nombre}.png`) });
  };
  /** Si llegan imagenes nuevas. */
  const se_mueve = async () => {
    const antes = await page.evaluate(() => globalThis.nexus.fotogramas());
    await esperar(700);
    return (await page.evaluate(() => globalThis.nexus.fotogramas())) > antes + 5;
  };
  /** Toca a un cuarto de la imagen y mira donde pulsa el PC. */
  const toque = async (x0, ancho, alto) => {
    aplicado.length = 0;
    const p = await page.evaluate(() => {
      const video = document.querySelector('video');
      const c = video.getBoundingClientRect();
      const k = Math.min(c.width / video.videoWidth, c.height / video.videoHeight);
      const [w, h] = [video.videoWidth * k, video.videoHeight * k];
      return { x: c.left + (c.width - w) / 2 + w / 4, y: c.top + (c.height - h) / 2 + h / 4 };
    });
    await page.touchscreen.tap(p.x, p.y);
    await hasta(() => aplicado.some((a) => a.linea.includes('Up')), 3_000);
    const i = aplicado.findIndex((a) => a.linea.includes('Down'));
    const m = /MoveCursor \{ x: (-?\d+), y: (-?\d+)/.exec(aplicado[i - 1]?.linea ?? '');
    const bien = m && Math.abs(m[1] - (x0 + ancho / 4)) < 6 && Math.abs(m[2] - alto / 4) < 6;
    comprobar(bien, `el toque cae en esa pantalla (${m ? `${m[1]},${m[2]}` : 'no llego'})`);
  };

  console.log('Una sola pantalla');
  comprobar(await se_ve(1280, '') !== null, 'se ve, y sin boton para cambiar');

  console.log('Se conecta otra');
  host.stdin.write('pantallas 1 2\n');
  comprobar(await se_ve(1280, '1/2') !== null, 'aparece el boton y se sigue viendo la misma');
  comprobar(await se_mueve(), 'la imagen sigue');
  await toque(0, 1280, 720);
  const sobra = await page.evaluate(() =>
    document.querySelector('#desconectar').getBoundingClientRect().right - innerWidth);
  comprobar(sobra <= 0, 'caben todos los botones en un telefono de pie');
  await capturar('primera');

  console.log('Se cambia de pantalla');
  await page.locator('#ampliar').tap();
  comprobar((await estado()).ampliada, 'con la imagen ampliada');
  await boton.tap();
  const tarda = await se_ve(800, '2/2');
  comprobar(tarda !== null, `se ve la segunda en ${tarda} ms`);
  comprobar(!(await estado()).ampliada, 'y entera, sin ampliar');
  await toque(1280, 800, 600);
  await capturar('segunda');

  console.log('Se quita la otra: la que se ve pasa a ser la primera de la lista');
  host.stdin.write('pantallas 2\n');
  comprobar(await se_ve(800, '') !== null, 'se sigue viendo la misma, y el boton se va');
  comprobar(await se_mueve(), 'la imagen sigue');
  await toque(1280, 800, 600);

  console.log('Se corta la conexion viendo la segunda');
  host.stdin.write('pantallas 1 2\n');
  comprobar(await se_ve(800, '2/2') !== null, 'vuelve la otra y se sigue viendo la misma');
  host.kill('SIGSTOP');
  const cortada = await hasta(async () => (await estado()).ancho === 0, 20_000);
  host.kill('SIGCONT');
  comprobar(cortada !== null, 'la pagina nota el corte');
  comprobar(await se_ve(800, '2/2', 20_000) !== null, 'vuelve sola, y a la misma pantalla');
  await toque(1280, 800, 600);

  console.log('Se quita la que se ve');
  host.stdin.write('pantallas 1\n');
  const pasa = await se_ve(1280, '');
  comprobar(pasa !== null, `se pasa sola a la que queda en ${pasa} ms`);
  comprobar(await se_mueve(), 'la imagen sigue');
  await toque(0, 1280, 720);

  console.log('Se actualiza el PC con la pagina abierta');
  const programa = () => page.evaluate(() => document.querySelector('script[src]').src.split('/').pop());
  actualizada = true;
  host.kill('SIGSTOP');
  await hasta(async () => (await estado()).ancho === 0, 20_000);
  host.kill('SIGCONT');
  const nueva = await hasta(async () => await programa().catch(() => '') === 'index-otra.js', 25_000);
  comprobar(nueva !== null, 'al volver sola, carga la version nueva');
  comprobar(await se_ve(1280, '', 20_000) !== null, 'y sigue conectada sin tocar nada');
  comprobar(errores.length === 0, `sin errores en la pagina ${errores.join('; ')}`);
} finally {
  await navegador.close();
  servidor.close();
  host.kill('SIGKILL');
}
if (fallos.length) process.exit(1);
console.log('\nSe puede ver cada pantalla del PC.');

// Comprueba en Chromium que se puede copiar y pegar texto entre un teléfono y el PC, solo
// al pulsar el botón, sin que el texto quede escrito en ninguna parte.
//
// Uso: node scripts/verificar-portapapeles.mjs [carpeta para las capturas]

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
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, RUST_LOG: 'debug' },
});
const dicho = [];
/** Lo que aplica el PC, con la hora a la que llega. */
const aplicado = [];
/** Todo lo que el host escribe en su registro. */
let registro = '';
let resto = '';
host.stderr.on('data', (d) => { registro += d; });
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
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await contexto.newPage();
  const errores = [];
  page.on('pageerror', (e) => errores.push(String(e)));
  host.stdin.write('emparejar desatendido\n');
  await page.goto(`http://127.0.0.1:${servidor.address().port}/${new URL(await aviso('ENLACE')).hash}`);
  host.stdin.write(`autorizar ${(await aviso('PIDE')).split(' ')[1]}\n`);

  const capturas = process.argv[2];
  const capturar = async (nombre) => {
    if (capturas) await page.screenshot({ path: join(capturas, `${nombre}.png`) });
  };
  const pulsar = async (cual) => {
    await page.locator('#copiar-pegar').tap();
    await page.locator(cual).tap();
  };
  const aqui = () => page.evaluate(() => navigator.clipboard.readText());
  const ponerAqui = (texto) => page.evaluate((t) => navigator.clipboard.writeText(t), texto);
  const enElPc = (texto) => host.stdin.write(`copiar ${JSON.stringify(texto)}\n`);
  /** Espera un aviso en la pagina. */
  const avisa = async (parte) => {
    const bien = await hasta(async () =>
      (await page.locator('#aviso').textContent()).includes(parte)
        && await page.locator('#aviso').isVisible());
    comprobar(bien !== null, `avisa: «${(await page.locator('#aviso-texto').textContent()).trim()}»`);
  };
  const copiado = () => dicho.filter((l) => l.startsWith('COPIADO')).map((l) => JSON.parse(l.slice(8)));

  comprobar(await hasta(() => page.evaluate(() => globalThis.nexus.pantallaViva)) !== null, 'se ve el PC');
  const SECRETO = 'Clave-muy-secreta ñandú 10 € 😀';

  console.log('Los botones, en un telefono de pie');
  host.stdin.write('pantallas 1 2\n');
  await page.locator('#otra-pantalla').waitFor();
  await esperar(2_500);
  await capturar('barra');
  await page.locator('#ampliar').tap();
  for (const ancho of [390, 375]) {
    await page.setViewportSize({ width: ancho, height: 750 });
    // Hasta que hay fps se lee otro texto, mas largo: medir antes daria otra cosa.
    const conFps = await hasta(async () => /×.*fps/.test(await page.locator('#estado').textContent()), 15_000);
    if (conFps === null) comprobar(false, `se leen los fps, y no «${await page.locator('#estado').textContent()}»`);
    await capturar(`barra-${ancho}`);
    const barra = await page.evaluate(() => {
      const botones = [...document.querySelectorAll('header button')].filter((b) => b.offsetWidth);
      return {
        cuantos: botones.length,
        sobra: innerWidth - Math.max(...botones.map((b) => b.getBoundingClientRect().right)),
        alto: document.querySelector('header').offsetHeight,
      };
    });
    comprobar(barra.cuantos === 7 && barra.sobra >= 0 && barra.alto < 60,
      `con ${ancho} de ancho y ampliada, caben los ${barra.cuantos} en una fila (${barra.alto} px)`);
  }
  await page.setViewportSize({ width: 390, height: 750 });
  await page.locator('#reducir').tap();
  await page.locator('#copiar-pegar').tap();
  await capturar('menu');
  aplicado.length = 0;
  await page.touchscreen.tap(195, 500);
  await esperar(300);
  comprobar(await page.locator('#menu').isHidden(), 'tocar fuera cierra el menu');
  comprobar(aplicado.length === 0, 'y ese toque no llega al PC');

  console.log('Del telefono al PC');
  await ponerAqui(`${SECRETO}\nsegunda`);
  await esperar(500);
  comprobar(copiado().length === 0, 'sin pulsar el boton, no viaja nada');
  await page.locator('#ver-teclado').tap();
  aplicado.length = 0;
  await pulsar('#pegar');
  await avisa('Pegado en el PC');
  await capturar('aviso');
  comprobar(copiado().at(-1) === `${SECRETO}\r\nsegunda`, 'llega igual, con las lineas de Windows');
  await hasta(() => aplicado.length > 0, 2_000);
  comprobar(aplicado.length === 1 && /ctrl: true.*KeyCode\("KeyV"\)/.test(aplicado[0].linea), 'y se pega, una vez');
  comprobar(await page.evaluate(() => document.activeElement?.id === 'teclado'), 'el teclado sigue abierto');

  console.log('Del PC al telefono');
  enElPc('Del PC: ñ €\r\notra linea');
  await esperar(500);
  comprobar(await aqui() === `${SECRETO}\nsegunda`, 'sin pulsar el boton, no viaja nada');
  await pulsar('#copiar');
  await avisa('Copiado');
  comprobar(await aqui() === 'Del PC: ñ €\notra linea', 'llega igual');

  console.log('Si el navegador quiere otra pulsacion');
  await page.evaluate(() => {
    navigator.clipboard.write = () => Promise.reject(new DOMException('', 'NotAllowedError'));
  });
  enElPc('a la segunda');
  await pulsar('#copiar');
  await avisa('ya está aquí');
  await capturar('segunda');
  comprobar(!(await page.locator('body').textContent()).includes('a la segunda'), 'el texto no se ensena');
  await page.locator('#copiar-ahora').tap();
  await avisa('Copiado');
  comprobar(await aqui() === 'a la segunda', 'y se copia');

  console.log('Lo que no puede ser');
  enElPc(null);
  await pulsar('#copiar');
  await avisa('no hay ningún texto');
  const antes = copiado().length;
  await ponerAqui('x'.repeat(33_000));
  aplicado.length = 0;
  await pulsar('#pegar');
  await avisa('demasiado largo');
  await ponerAqui('"'.repeat(30_000));
  await pulsar('#pegar');
  await avisa('Pegado en el PC');
  comprobar(copiado().length === antes + 1 && copiado().at(-1).length === 30_000, 'uno largo que cabe, si');
  await page.evaluate(() => {
    navigator.clipboard.readText = () => Promise.reject(new DOMException('', 'NotAllowedError'));
  });
  await pulsar('#pegar');
  await avisa('dar permiso');
  await page.evaluate(() => { delete navigator.clipboard.readText; });

  console.log('Se le quita el permiso durante la sesion');
  await ponerAqui('no debe llegar');
  enElPc('no debe salir');
  host.stdin.write('solo-ver-y-tocar\n');
  await esperar(1_500);
  aplicado.length = 0;
  await pulsar('#pegar');
  await avisa('no deja');
  comprobar(!copiado().includes('no debe llegar') && aplicado.length === 0, 'no llega nada al PC');
  await pulsar('#copiar');
  await avisa('no deja');
  comprobar(await aqui() === 'no debe llegar', 'ni sale nada de el');
  comprobar(await page.evaluate(() => globalThis.nexus.pantallaViva), 'y se sigue viendo');

  console.log('El texto no queda escrito');
  const rastro = await page.evaluate(() => JSON.stringify([
    globalThis.nexus.pasos, { ...localStorage }, { ...sessionStorage }, document.body.innerHTML,
  ]));
  const secretos = ['Clave-muy-secreta', 'Del PC:', 'a la segunda', 'no debe'];
  comprobar(!secretos.some((s) => rastro.includes(s)), 'en la pagina');
  comprobar(registro.length > 1_000 && !secretos.some((s) => registro.includes(s)),
    `ni en el registro del PC, con todo el detalle (${Math.round(registro.length / 1024)} KiB)`);

  comprobar(errores.length === 0, `sin errores en la pagina ${errores.join(' | ')}`);
} finally {
  await navegador.close();
  host.kill('SIGKILL');
  servidor.close();
}

console.log(fallos.length ? `\nFallan ${fallos.length} comprobaciones.` : '\nSe puede copiar y pegar.');
process.exit(fallos.length ? 1 : 0);

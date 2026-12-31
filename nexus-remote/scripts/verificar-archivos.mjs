// Comprueba en Chromium que desde un teléfono se ven las carpetas que el PC comparte, y solo
// esas, y que lo que se descarga llega idéntico.
//
// Uso: node scripts/verificar-archivos.mjs [carpeta para las capturas]

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

/** La misma politica con la que el servidor sirve la pagina. */
const POLITICA = /WEB_POLICY: &str = "([^;][\s\S]*?)";/.exec(
  await readFile(join(RAIZ, 'server/signaling/src/routes.rs'), 'utf8'))[1].replace(/\\\s+/g, '');
const servidor = createServer(async (peticion, respuesta) => {
  const ruta = (peticion.url ?? '/').split('?')[0];
  try {
    const cuerpo = await readFile(join(DIST, ruta === '/' ? 'index.html' : ruta));
    const tipo = { '.html': 'text/html', '.js': 'text/javascript' }[extname(ruta) || '.html'];
    respuesta.writeHead(200, {
      'content-type': tipo ?? 'application/octet-stream', 'content-security-policy': POLITICA,
    }).end(cuerpo);
  } catch {
    respuesta.writeHead(404).end();
  }
});
await new Promise((r) => servidor.listen(0, '127.0.0.1', r));

const host = spawn(join(RAIZ, 'target/debug/examples/host_de_pruebas'), [], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, RUST_LOG: 'warn' },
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

const base = await mkdtemp(join(tmpdir(), 'nexus-archivos-'));
const uno = join(base, 'uno');
const dos = join(base, 'dos');
const RARO = 'Informe ñandú 10 €.pdf';
/** Un nombre que, puesto como HTML, se ejecutaria. */
const CODIGO = '<img src=x onerror=alert(1)>.txt';
const GRANDE = 60 * 1024 * 1024;
await mkdir(join(uno, 'muchos'), { recursive: true });
await mkdir(dos);
await writeFile(join(base, 'secreto.txt'), 'no se comparte');
await writeFile(join(uno, RARO), randomBytes(150_000));
await writeFile(join(uno, 'vacio.txt'), '');
await writeFile(join(uno, CODIGO), 'x');
await writeFile(join(uno, '.oculto'), 'x');
await writeFile(join(uno, 'grande.bin'), randomBytes(GRANDE));
await writeFile(join(uno, 'enorme.bin'), '');
await truncate(join(uno, 'enorme.bin'), 300 * 1024 * 1024);
await symlink(join(base, 'secreto.txt'), join(uno, 'secreto.txt'));
for (let i = 0; i < 250; i += 1) {
  await writeFile(join(uno, 'muchos', `a${String(i).padStart(3, '0')}.txt`), 'x');
}

const navegador = await chromium.launch({
  args: ['--no-sandbox'],
  // Sin un idioma con acentos, Chromium cambia el nombre de lo que guarda.
  env: { ...process.env, LC_ALL: 'C.UTF-8' },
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

  const capturas = process.argv[2];
  const capturar = async (nombre) => {
    if (capturas) await page.screenshot({ path: join(capturas, `${nombre}.png`) });
  };
  const compartir = (...carpetas) => host.stdin.write(`compartir ${JSON.stringify(carpetas)}\n`);
  const abrir = async () => {
    await page.locator('#copiar-pegar').tap();
    await page.locator('#ver-archivos').tap();
  };
  const cerrar = () => page.locator('#archivos-cerrar').tap();
  const lista = () => page.locator('#archivos li').allTextContents();
  const sale = (parte, tope) => hasta(async () => (await lista()).some((l) => l.includes(parte)), tope);
  const entrar = (nombre) => page.locator('#archivos li button', { hasText: nombre }).first().tap();
  const aviso_ = () => page.locator('#archivos-aviso').textContent();
  const avisa = (parte, tope = 20_000) => hasta(async () => (await aviso_()).includes(parte), tope);
  /** Lo descarga y guarda, y dice si es identico. */
  const bajar = async (nombre) => {
    const desde = performance.now();
    await entrar(nombre);
    if (await avisa('ya está aquí', 40_000) === null) return `no llego: ${await aviso_()}`;
    const ms = performance.now() - desde;
    const [baja] = await Promise.all([
      page.waitForEvent('download'), page.locator('#archivos-accion').tap(),
    ]);
    const suma = (d) => createHash('sha256').update(d).digest('hex');
    const llega = await readFile(await baja.path());
    const igual = suma(llega) === suma(await readFile(join(uno, nombre)));
    return igual && baja.suggestedFilename() === nombre ? Math.round(ms) : `distinto (${baja.suggestedFilename()})`;
  };
  comprobar(await hasta(() => page.evaluate(async () => await globalThis.nexus.fotogramas() > 0)) !== null, 'se ve el PC');

  console.log('Sin carpetas compartidas');
  await abrir();
  comprobar(await sale('todavía no comparte') !== null, `lo dice, y donde se eligen (${await lista()})`);
  await cerrar();

  console.log('Se comparte una con la sesion abierta');
  compartir(['Descargas', uno]);
  await esperar(300);
  await abrir();
  comprobar(await sale('Descargas') !== null && (await lista()).length === 1, 'sale con el nombre que se le puso');
  await entrar('Descargas');
  comprobar(await sale(RARO) !== null, 'y dentro estan sus archivos');
  comprobar(!(await lista()).some((l) => /oculto|secreto/.test(l)), 'menos los ocultos y lo que lleva fuera');
  comprobar(await sale(CODIGO) !== null && await page.locator('#archivos img').count() === 0, 'un nombre con codigo se ve como texto');
  await capturar('archivos');

  console.log('Descargar');
  let tardo = await bajar(RARO);
  comprobar(typeof tardo === 'number', `uno pequeno con acentos, identico (${tardo} ms)`);
  tardo = await bajar('vacio.txt');
  comprobar(typeof tardo === 'number', `uno vacio, identico (${tardo} ms)`);
  // En un iPhone se ofrece el menu de compartir. Aqui se hace pasar por uno.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'iPhone', configurable: true });
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
    navigator.canShare = () => true;
    navigator.share = async ({ files: [f] }) => {
      globalThis.compartido = `${f.name} ${f.type} ${f.size} ${navigator.userActivation.isActive}`;
    };
  });
  await entrar(RARO);
  await avisa(`«${RARO}» ya está aquí`);
  await page.locator('#archivos-accion').tap();
  await hasta(() => page.evaluate(() => Boolean(globalThis.compartido)), 2_000);
  const compartido = await page.evaluate(() => globalThis.compartido);
  comprobar(compartido === `${RARO} application/pdf 150000 true`,
    `en un iPhone, abre el menu de compartir dentro de la pulsacion (${compartido})`);
  await page.evaluate(() => { navigator.canShare = undefined; });
  // Mientras llega uno grande, lo demas tiene que seguir.
  await entrar('grande.bin');
  await avisa('Descargando');
  const antes = await page.evaluate(() => globalThis.nexus.fotogramas());
  aplicado.length = 0;
  let maximo = 0;
  let toques = 0;
  while ((await aviso_()).includes('Descargando')) {
    const desde = performance.now();
    aplicado.length = 0;
    await page.evaluate(() => {
      const t = document.querySelector('#teclado');
      t.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }));
    });
    if (await hasta(() => aplicado.length > 0, 5_000) === null) { maximo = 5_000; break; }
    maximo = Math.max(maximo, Math.round(aplicado[0].hora - desde));
    toques += 1;
    if (toques === 3) await capturar('descargando');
    await esperar(50);
  }
  const vistos = await page.evaluate(() => globalThis.nexus.fotogramas()) - antes;
  comprobar(toques > 2 && maximo < 300, `mientras baja uno grande, una tecla tarda como mucho ${maximo} ms (${toques} veces)`);
  comprobar(vistos > 5, `y la imagen sigue (${vistos} imagenes)`);
  await capturar('listo');
  tardo = await bajar('grande.bin');
  comprobar(typeof tardo === 'number', `uno de ${GRANDE / 1024 / 1024} MB, identico (${tardo} ms)`);

  console.log('Una carpeta con muchos, y volver');
  await entrar('muchos');
  comprobar(await sale('a000') !== null && !(await lista()).some((l) => l.includes('a249')), 'sale la primera parte');
  await entrar('Ver más');
  comprobar(await sale('a249') !== null && (await lista()).length === 250, 'y despues el resto');
  await page.locator('#archivos-atras').tap();
  comprobar(await sale(RARO) !== null, 'se vuelve atras');

  console.log('Lo que no puede ser');
  await entrar('enorme.bin');
  comprobar(await avisa('demasiado grande', 2_000) !== null, 'uno que no cabe se dice antes de empezar');
  await entrar('grande.bin');
  await avisa('Descargando');
  await page.locator('#archivos-accion').tap();
  await esperar(500);
  comprobar(await aviso_() === '', 'se puede cancelar');
  tardo = await bajar(RARO);
  comprobar(typeof tardo === 'number', 'y despues descargar otro');
  await entrar('grande.bin');
  await avisa('Descargando');
  compartir(['Otra', dos]);
  comprobar(await avisa('no se descargó', 5_000) !== null, 'dejar de compartir la carpeta corta la descarga');
  await entrar('muchos');
  comprobar(await sale('ya no se comparte') !== null, 'y no deja seguir mirando');
  await cerrar();
  host.stdin.write('solo-ver-y-tocar\n');
  await esperar(500);
  await abrir();
  comprobar(await sale('no deja a este dispositivo') !== null, 'sin permiso no se ve nada');
  await cerrar();
  comprobar(await page.evaluate(() => globalThis.nexus.pantallaViva), 'y se sigue viendo el PC');

  comprobar(errores.length === 0, `sin errores en la pagina ${errores.join(' | ')}`);
} finally {
  await navegador.close();
  host.kill('SIGKILL');
  servidor.close();
  await rm(base, { recursive: true });
}

console.log(fallos.length ? `\nFallan ${fallos.length} comprobaciones.` : '\nSe pueden descargar archivos.');
process.exit(fallos.length ? 1 : 0);

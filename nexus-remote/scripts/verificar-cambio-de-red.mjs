// La parte de `verificar-cambio-de-red.sh` que corre dentro de la red del PC.
//
// Lo que se comprueba: que la sesión vuelve sola tras un cambio de red o un corte, sin
// que nadie toque nada en ningún extremo, y que **no** vuelve cuando alguien la cortó.

import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer as createTunel } from 'node:net';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'apps/web-client/dist');
const PC = '10.9.0.1';
const require = createRequire(import.meta.url);
const chromium = (() => {
  for (const sitio of ['playwright', '/opt/node22/lib/node_modules/playwright']) {
    try { return require(sitio).chromium; } catch { /* el siguiente */ }
  }
  throw new Error('no se encontro Playwright');
})();

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
/** Se acabo este caso, sin fallos. */
class Terminada extends Error {}
const fallos = [];
const comprobar = (bien, texto) => {
  console.log(`  ${bien ? 'ok  ' : 'MAL '} ${texto}`);
  if (!bien) fallos.push(texto);
};
/** Segundos hasta que se cumple, o `null` si no llega a cumplirse. */
const hasta = async (condicion, segundos) => {
  const desde = Date.now();
  while (Date.now() - desde < segundos * 1000) {
    if (await condicion()) return ((Date.now() - desde) / 1000).toFixed(1);
    await esperar(100);
  }
  return null;
};

const [TELEFONO, CASO] = process.argv.slice(2);
const ip = (...orden) => execFileSync('ip', ['-n', TELEFONO, ...orden]);
const redes = { wifi: '10.1.0', datos: '10.2.0' };
const poner = (red) => {
  ip('addr', 'replace', `${redes[red]}.2/24`, 'dev', red);
  ip('link', 'set', red, 'up');
  ip('route', 'replace', 'default', 'via', `${redes[red]}.1`);
};
const quitar = (red) => {
  ip('link', 'set', red, 'down');
  ip('addr', 'flush', 'dev', red);
};

const pagina = createServer(async (peticion, respuesta) => {
  const ruta = (peticion.url ?? '/').split('?')[0];
  try {
    const cuerpo = await readFile(join(DIST, ruta === '/' ? 'index.html' : ruta));
    const tipo = { '.html': 'text/html', '.js': 'text/javascript' }[extname(ruta) || '.html'];
    respuesta.writeHead(200, { 'content-type': tipo ?? 'application/octet-stream' }).end(cuerpo);
  } catch {
    respuesta.writeHead(404).end();
  }
});
await new Promise((r) => pagina.listen(0, PC, r));

const host = spawn(join(RAIZ, 'target/debug/examples/host_de_pruebas'), [], {
  env: { ...process.env, RUST_LOG: 'warn,nexus=info' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const registro = [];
host.stderr.on('data', (d) => registro.push(String(d)));
const dicho = [];
let resto = '';
host.stdout.on('data', (d) => {
  const lineas = (resto + d).split('\n');
  resto = lineas.pop();
  dicho.push(...lineas);
});
const aviso = async (tipo) => {
  if ((await hasta(() => dicho.some((l) => l.startsWith(tipo)), 30)) === null) {
    throw new Error(`el host no dijo ${tipo}`);
  }
  const i = dicho.findIndex((l) => l.startsWith(tipo));
  return dicho.splice(i, 1)[0].slice(tipo.length).trim();
};
const ordenar = (orden) => host.stdin.write(`${orden}\n`);

poner('wifi');
// Si Chromium arranca justo cuando la red cambia, a veces no se entera de ninguna.
await esperar(2_000);
const navegador = await chromium.launch({
  args: [
    '--no-sandbox',
    `--unsafely-treat-insecure-origin-as-secure=http://${PC}:${pagina.address().port}`,
  ],
  executablePath: process.env.NEXUS_NAVEGADOR,
});
try {
  // El servidor de pruebas solo escucha dentro del PC: esto lo saca a la red.
  const dentro = Number(new URL(JSON.parse(`{${await aviso('{')}`).url).port);
  const tunel = createTunel((fuera) => {
    const socket = connect(dentro, '127.0.0.1');
    fuera.pipe(socket).pipe(fuera);
    fuera.on('error', () => socket.destroy());
    socket.on('error', () => fuera.destroy());
  });
  await new Promise((r) => tunel.listen(0, PC, r));

  const page = await navegador.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (e) => comprobar(false, `error en la pagina: ${e.message}`));
  const abrir = async () => {
    ordenar('emparejar desatendido');
    const enlace = new URL(await aviso('ENLACE')).hash
      .replace(/servidor=[^&]+/, `servidor=${encodeURIComponent(`ws://${PC}:${tunel.address().port}/v1/signaling`)}`);
    await page.goto(`http://${PC}:${pagina.address().port}/?v=${Math.random()}${enlace}`);
    ordenar(`autorizar ${(await aviso('PIDE')).split(' ')[1]}`);
  };
  /** Cuanto tarda en moverse la imagen: diez fotogramas nuevos. */
  const imagen = async (segundos) => {
    const cuenta = () => page.evaluate(async () =>
      (globalThis.nexus.pantallaViva ? globalThis.nexus.fotogramas() : 0)).catch(() => 0);
    let desde = await cuenta();
    return hasta(async () => {
      const n = await cuenta();
      if (n < desde) desde = n;
      return n - desde >= 10;
    }, segundos);
  };
  const vuelve = async (que) => {
    const tardo = await imagen(40);
    comprobar(tardo !== null, `${que} (${tardo} s)`);
    if (tardo === null) throw new Error((await page.evaluate(() => globalThis.nexus.pasos.slice(-12))).join('\n'));
  };
  const volviendo = () => page.locator('#volviendo').isVisible();
  const motivo = () => page.evaluate(() => globalThis.nexus.error);
  /** Un clic en el centro llega al PC. */
  const obedece = async () => {
    dicho.length = 0;
    await page.mouse.click(640, 400);
    return (await hasta(() => dicho.some((l) => /^ENTRADA .*Down/.test(l)), 3)) !== null;
  };
  const sesiones = () => registro.join('').split('SessionStarted').length - 1;
  const fuera = () => page.locator('#tarjeta').isVisible();

  console.log('En casa, por el WiFi');
  await abrir();
  if ((await imagen(15)) === null) {
    console.log(await page.evaluate(() => globalThis.nexus.pasos), JSON.stringify(await page.evaluate(() => globalThis.nexus.diagnostico()), null, 1));
    throw new Error('no se llego a ver el PC');
  }
  comprobar(true, 'se ve el PC');

  if (CASO === 'pausa') {
    console.log('Se cambia de aplicacion 35 s, mas de lo que espera el PC, y se vuelve');
    // Como en un iPhone: primero se avisa a la pagina y luego se para todo, tambien
    // lo que le llegue por la red.
    const ver = (como) => page.evaluate((valor) => {
      Object.defineProperty(document, 'visibilityState', { value: valor, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, como);
    const procesos = (senal) => execFileSync('sh', ['-c', `ip netns pids ${TELEFONO} | xargs kill -${senal}`]);
    await ver('hidden');
    procesos('STOP');
    await esperar(35_000);
    comprobar(registro.join('').includes('NetworkLost'), 'el PC ya la habia dado por perdida');
    procesos('CONT');
    await esperar(1_500);
    const habia = sesiones();
    await esperar(3_000);
    comprobar(sesiones() === habia, 'escondida, la pagina no abre nada');
    await ver('visible');
    await vuelve('al volver a mirarla, la imagen vuelve sola');
    comprobar(await obedece(), 'y el raton obedece');
    throw new Terminada();
  }

  console.log('El telefono pasa del WiFi a los datos');
  await page.click('#ampliar');
  quitar('wifi');
  await esperar(1_000);
  poner('datos');
  const cambio = Date.now();
  comprobar((await hasta(volviendo, 15)) !== null, 'la pagina avisa de que esta volviendo');
  await vuelve('la imagen vuelve sola');
  const total = Math.round((Date.now() - cambio) / 1000);
  comprobar(total < 15, `en ${total} s desde que cambio la red`);
  comprobar(await obedece(), 'y el raton obedece');
  comprobar(!dicho.some((l) => /^(PIDE|LLAMA)/.test(l)), 'sin emparejar ni aceptar nada en el PC');
  comprobar(await page.evaluate(() => document.querySelector('video').getBoundingClientRect().width > 1500),
    'con la imagen ampliada como estaba');

  console.log('Doce segundos sin ninguna red');
  quitar('datos');
  await esperar(12_000);
  await page.mouse.click(640, 400);
  const antes = dicho.length;
  poner('wifi');
  await vuelve('vuelve al volver la red');
  comprobar(!dicho.slice(antes).some((l) => /Down/.test(l)), 'lo que se pulso sin red no llega despues');

  console.log('Lo cortan en el PC');
  let habia = sesiones();
  ordenar('cortar');
  comprobar((await hasta(fuera, 5)) !== null && /la corto una persona/.test(await motivo()),
    `la pagina dice por que (${await motivo()})`);
  await esperar(4_000);
  comprobar(sesiones() === habia && await fuera(), 'y no vuelve por su cuenta');

  console.log('Lo cortan en el PC mientras el telefono no tiene red');
  await page.click('#conectar');
  await vuelve('pulsando Conectar se entra otra vez');
  habia = sesiones();
  quitar('wifi');
  const callado = () => registro.join('').split('no contesta').length;
  const calladas = callado();
  comprobar((await hasta(() => callado() > calladas, 15)) !== null,
    'el PC nota que el telefono no contesta');
  ordenar('cortar');
  poner('datos');
  comprobar((await hasta(fuera, 25)) !== null && /una persona corto/.test(await motivo()),
    `no vuelve a entrar solo (${await motivo()})`);
  comprobar(sesiones() === habia, 'ni llega a abrirse otra sesion');

  console.log('Le retiran la autorizacion mientras no tiene red');
  await page.click('#conectar');
  await vuelve('a proposito si se entra');
  quitar('datos');
  await hasta(volviendo, 15);
  ordenar('revocar');
  await esperar(500);
  poner('wifi');
  comprobar((await hasta(fuera, 25)) !== null && /rechazo la sesion/.test(await motivo()),
    `deja de insistir (${await motivo()})`);

  console.log('Desconectar mientras esta volviendo');
  await abrir();
  await vuelve('emparejado de nuevo');
  habia = sesiones();
  quitar('wifi');
  await hasta(volviendo, 15);
  await page.click('#desconectar');
  poner('datos');
  await esperar(5_000);
  comprobar(sesiones() === habia && await fuera(), 'no vuelve');
} catch (error) {
  if (!(error instanceof Terminada)) throw error;
} finally {
  await navegador.close();
  pagina.close();
  host.kill('SIGKILL');
  const { NEXUS_REGISTRO: archivo } = process.env;
  if (archivo) writeFileSync(archivo, registro.join(''));
  else if (fallos.length) console.log(registro.join('').split('\n').slice(-60).join('\n'));
}
if (fallos.length) process.exit(1);
console.log('\nLa sesion vuelve sola al cambiar de red.');
process.exit(0);

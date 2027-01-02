// Comprueba en Chromium que el mando conectado al teléfono llega al PC tal como está.
//
// El navegador y el PC son de verdad, con su cifrado y sus permisos. El mando no: Chromium
// no tiene ninguno aquí, así que se cambia lo que el navegador dice de él. Que los juegos lo
// vean se prueba en Windows 11, en `crates/input/src/platform/gamepad.rs`.
//
// Uso: node scripts/verificar-mando.mjs [captura.png]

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
  env: { ...process.env, RUST_LOG: 'warn' },
});
const dicho = [];
let resto = '';
host.stderr.resume();
host.stdout.on('data', (d) => {
  const lineas = (resto + d).split('\n');
  resto = lineas.pop();
  dicho.push(...lineas);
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
  // Para poder cortar la conexion desde aqui.
  await page.addInitScript(() => {
    globalThis.conexiones = [];
    globalThis.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...a) { super(...a); globalThis.conexiones.push(this); }
    };
  });
  await page.addInitScript(() => {
    const boton = (value) => ({ value, pressed: value > 0.5, touched: value > 0 });
    globalThis.elMando = null;
    globalThis.elOtro = null;
    navigator.getGamepads = () => [globalThis.elOtro, globalThis.elMando];
    globalThis.ponerMando = (cambios, cual = 'elMando') => {
      globalThis[cual] = {
        index: cual === 'elMando' ? 1 : 0, connected: true, mapping: 'standard', id: 'Xbox', timestamp: 0,
        axes: [0, 0, 0, 0], ...cambios,
        buttons: Array.from({ length: 17 }, (_, n) => boton(cambios?.botones?.[n] ?? 0)),
      };
    };
    globalThis.avisarMando = (que) => {
      const evento = new Event(que);
      evento.gamepad = globalThis.elMando;
      // Al avisar de que se fue, el navegador ya no lo da.
      if (que === 'gamepaddisconnected') globalThis.elMando = null;
      dispatchEvent(evento);
    };
  });
  page.on('pageerror', (e) => errores.push(String(e)));
  host.stdin.write('emparejar desatendido\n');
  await page.goto(`http://127.0.0.1:${servidor.address().port}/${new URL(await aviso('ENLACE')).hash}`);
  host.stdin.write(`autorizar ${(await aviso('PIDE')).split(' ')[1]}\n`);

  const decir = async (orden) => {
    host.stdin.write(`${orden}\n`);
    // El PC de pruebas no contesta a las ordenes.
    await esperar(200);
  };
  const avisa = async (parte) => comprobar(await hasta(async () =>
    (await page.locator('#aviso-texto').textContent()).includes(parte)) !== null, `avisa: «${parte}»`);
  /** Cada vez que el PC conecto o quito un mando: «jugador si» o «jugador no». */
  const conexiones = () => dicho.filter((l) => l.startsWith('ENTRADA ConnectGamepad'))
    .map((l) => `${/player: (\d)/.exec(l)[1]} ${l.includes('true') ? 'si' : 'no'}`);
  const llegados = (jugador = 0) =>
    dicho.filter((l) => l.startsWith(`ENTRADA Gamepad { player: ${jugador},`));
  /** Como tiene el PC el mando, con los nombres del protocolo. */
  const enElPc = (jugador) => Object.fromEntries(
    [...(llegados(jugador).at(-1) ?? '').matchAll(/(\w+): (-?\d+)/g)].slice(1)
      .map(([, nombre, valor]) => [nombre, Number(valor)]));
  const quieto = { buttons: 0, left_trigger: 0, right_trigger: 0, left_x: 0, left_y: 0, right_x: 0, right_y: 0 };
  const esta = (estado, jugador) => hasta(() => JSON.stringify(enElPc(jugador)) === JSON.stringify({ ...quieto, ...estado }));
  const poner = (cambios = {}) => page.evaluate((c) => globalThis.ponerMando(c), cambios);
  const evento = (que) => page.evaluate((q) => globalThis.avisarMando(q), que);

  comprobar(await hasta(() => page.evaluate(() => globalThis.nexus.pantallaViva)) !== null, 'se ve el PC');
  await esperar(1_000);
  comprobar(conexiones().length === 0, 'sin mando aqui, el PC no crea ninguno');

  console.log('Se conecta');
  await poner();
  await evento('gamepadconnected');
  await avisa('pulse un botón del mando');
  comprobar(conexiones().length === 0, 'sin pulsar nada, el PC aun no crea ninguno');
  await poner({ botones: { 0: 1 } });
  await avisa('Mando conectado al PC');
  await poner();
  if (process.argv[2]) await page.screenshot({ path: process.argv[2] });
  comprobar(conexiones().join() === '0 si', 'el PC crea uno, y solo uno');
  comprobar(await esta({}) !== null, 'y esta quieto');

  console.log('Cada boton es el suyo');
  const botones = [
    'A 12', 'B 13', 'X 14', 'Y 15', 'LB 8', 'RB 9', null, null, 'vista 5', 'menu 4',
    'palanca izquierda 6', 'palanca derecha 7', 'arriba 0', 'abajo 1', 'izquierda 2', 'derecha 3',
  ];
  const malos = [];
  for (const [n, cual] of botones.entries()) {
    if (!cual) continue;
    await poner({ botones: { [n]: 1 } });
    if (await esta({ buttons: 1 << Number(cual.split(' ').at(-1)) }) === null) malos.push(cual);
  }
  comprobar(malos.length === 0, `los catorce ${malos.join(', ')}`);
  await poner({ botones: { 6: 1, 7: 0.25 }, axes: [1, -1, -0.5, 0.5] });
  comprobar(await esta({
    left_trigger: 255, right_trigger: 64, left_x: 32767, left_y: 32767, right_x: -16383, right_y: -16384,
  }) !== null, `gatillos y palancas, con arriba hacia arriba (${JSON.stringify(enElPc())})`);

  console.log('A que ritmo');
  await esperar(300);
  let antes = llegados().length;
  await esperar(2_000);
  const latidos = llegados().length - antes;
  comprobar(latidos >= 6 && latidos <= 10, `quieto se repite cada cuarto de segundo (${latidos} en 2 s)`);
  const tardes = await page.evaluate(async () => {
    const t0 = performance.now();
    while (performance.now() - t0 < 2_000) {
      globalThis.ponerMando({ axes: [Math.sin(performance.now() / 200), 0, 0, 0] });
      await new Promise((r) => requestAnimationFrame(r));
    }
    return Math.round(performance.now() - t0);
  });
  await poner();
  const ritmo = Math.round((llegados().length - antes - latidos) * 1000 / tardes);
  comprobar(ritmo > 40, `moviendose llegan ${ritmo} por segundo`);
  antes = llegados().length;
  await poner({ botones: { 0: 1 } });
  await esperar(50);
  await poner();
  await esperar(300);
  comprobar(llegados().slice(antes).some((l) => l.includes('buttons: 4096')) && enElPc().buttons === 0,
    'una pulsacion de 50 ms llega, y se suelta');

  console.log('El raton y el teclado siguen');
  await poner({ botones: { 7: 1 } });
  await page.evaluate(() => addEventListener('click', () => { globalThis.atendido = true; }, { once: true, capture: true }));
  const clics = () => dicho.filter((l) => l.includes('button: Left')).length;
  await page.touchscreen.tap(195, 400);
  comprobar(await hasta(() => clics() === 2) !== null && enElPc().right_trigger === 255,
    'se puede tocar la pantalla con el gatillo apretado');
  comprobar(await page.evaluate(() => globalThis.atendido), 'y ese primer toque lo atiende tambien el navegador');
  await page.evaluate(() => {
    globalThis.deSafari = 0;
    addEventListener('click', () => { globalThis.deSafari += 1; }, true);
  });
  await esperar(700);
  await page.touchscreen.tap(195, 400);
  comprobar(await hasta(() => clics() === 4) !== null, 'otro toque, otro clic');
  await esperar(400);
  // Sin el primero, Safari no le pasa a la pagina lo que se pulsa en el mando.
  comprobar(clics() === 4 && await page.evaluate(() => globalThis.deSafari) === 0,
    'el navegador solo atiende el primero, y al PC no le llega dos veces');

  console.log('Dos mandos, dos jugadores');
  const otro = (cambios) => page.evaluate((c) => globalThis.ponerMando(c, 'elOtro'), cambios);
  await poner({ botones: { 0: 1 } });
  await otro({ axes: [1, 0, 0, 0] });
  await esperar(400);
  comprobar(conexiones().length === 1, 'el segundo no entra hasta que se pulsa algo en el');
  await otro({ botones: { 1: 1 } });
  await avisa('Mando del jugador 2');
  comprobar(conexiones().join() === '0 si,1 si', 'el PC crea otro');
  comprobar(await esta({ buttons: 8192 }, 1) !== null && enElPc().buttons === 4096, 'cada uno con lo suyo');
  await page.evaluate(() => {
    const evento = new Event('gamepaddisconnected');
    evento.gamepad = globalThis.elOtro;
    globalThis.elOtro = null;
    dispatchEvent(evento);
  });
  comprobar(await hasta(() => conexiones().at(-1) === '1 no') !== null, 'se quita uno');
  antes = llegados().length;
  comprobar(await hasta(() => llegados().length > antes) !== null && enElPc().buttons === 4096, 'y el otro sigue');
  await poner({ botones: { 7: 1 } });
  await esta({ right_trigger: 255 });

  console.log('La pagina se tapa');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  comprobar(await esta({}) !== null, 'se suelta todo');
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  comprobar(await esta({ right_trigger: 255 }) !== null, 'y al volver sigue como este');

  console.log('Vuelve tras un corte');
  await poner({ botones: { 1: 1 } });
  await esta({ buttons: 8192 });
  antes = conexiones().length;
  await page.evaluate(() => {
    const pc = globalThis.conexiones.at(-1);
    pc.close();
    pc.onconnectionstatechange();
  });
  comprobar(await hasta(() => conexiones().slice(antes).join() === '0 no,0 si', 20_000) !== null,
    'el PC lo quita y lo vuelve a poner');
  antes = llegados().length;
  comprobar(await hasta(() => llegados().length > antes) !== null && enElPc().buttons === 8192, 'y sigue como estaba');

  console.log('Se desconecta');
  await evento('gamepaddisconnected');
  await avisa('Mando desconectado');
  comprobar(await hasta(() => conexiones().at(-1) === '0 no') !== null, 'el PC lo quita');
  antes = llegados().length;
  await esperar(600);
  comprobar(llegados().length === antes, 'y no le llega nada mas');

  console.log('Lo que no puede ser');
  await poner({ mapping: '' });
  await evento('gamepadconnected');
  await avisa('No se reconoce ese mando');
  await decir('mando falta');
  await poner({ botones: { 0: 1 } });
  await evento('gamepadconnected');
  await avisa('le falta ViGEmBus');
  await decir('mando perdido');
  await evento('gamepadconnected');
  await avisa('no conectó el mando');
  await decir('mando bien');
  await evento('gamepadconnected');
  await avisa('Mando conectado al PC');
  await decir('solo-ver');
  await avisa('no deja a este dispositivo usar el mando');
  comprobar(await hasta(() => conexiones().at(-1) === '0 no') !== null, 'sin permiso se quita al momento');
  const ultimas = conexiones().length;
  await evento('gamepadconnected');
  await esperar(800);
  comprobar(conexiones().length === ultimas, 'y no se puede volver a poner');
  comprobar(await page.evaluate(() => globalThis.nexus.pantallaViva), 'se sigue viendo');

  comprobar(errores.length === 0, `sin errores en la pagina ${errores.join(' | ')}`);
} finally {
  await navegador.close();
  host.kill('SIGKILL');
  servidor.close();
}

console.log(fallos.length ? `\nFallan ${fallos.length} comprobaciones.` : '\nEl mando llega al PC.');
process.exit(fallos.length ? 1 : 0);

// Comprueba en Chromium que se oye en el teléfono lo que suena en el PC, solo si se pide.
//
// El PC de pruebas hace sonar un tono en cada canal. Aquí se mide el sonido ya
// descomprimido: qué tonos son, por qué lado salen y cuánto tardan.
//
// Uso: node scripts/verificar-sonido.mjs [carpeta para las capturas]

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
  page.on('pageerror', (e) => errores.push(String(e)));
  host.stdin.write('emparejar desatendido\n');
  await page.goto(`http://127.0.0.1:${servidor.address().port}/${new URL(await aviso('ENLACE')).hash}`);
  host.stdin.write(`autorizar ${(await aviso('PIDE')).split(' ')[1]}\n`);

  const capturas = process.argv[2];
  const decir = (orden) => host.stdin.write(`${orden}\n`);
  const pulsar = async () => {
    await page.locator('#copiar-pegar').tap();
    if (capturas) await page.screenshot({ path: join(capturas, 'sonido.png') });
    await page.locator('#oir').tap();
  };
  const encendido = async () => await page.locator('#oir').getAttribute('aria-pressed') === 'true';
  const capturando = () => dicho.filter((l) => l.startsWith('SONIDO')).at(-1) === 'SONIDO empieza';
  const avisa = async (parte) => comprobar(await hasta(async () =>
    (await page.locator('#aviso').textContent()).includes(parte)) !== null, `avisa: «${parte}»`);
  /** Lo que el navegador ha recibido de sonido. */
  const recibido = () => page.evaluate(async () => (await globalThis.nexus.diagnostico()).pistas
    .find((p) => p.type === 'inbound-rtp' && p.kind === 'audio') ?? {});
  /** Lo que suena en cada canal a 440 y a 1000 Hz, en decibelios. */
  const oido = () => page.evaluate(() => {
    const altavoz = document.querySelector('#altavoz');
    if (altavoz.paused || !altavoz.srcObject) return null;
    globalThis.oreja ??= new AudioContext();
    if (globalThis.oreja.flujo !== altavoz.srcObject) {
      const partir = globalThis.oreja.createChannelSplitter(2);
      globalThis.oreja.createMediaStreamSource(altavoz.srcObject).connect(partir);
      globalThis.oreja.canales = [0, 1].map((n) => {
        const mirar = globalThis.oreja.createAnalyser();
        [mirar.fftSize, mirar.smoothingTimeConstant] = [2048, 0];
        partir.connect(mirar, n);
        return mirar;
      });
      globalThis.oreja.flujo = altavoz.srcObject;
    }
    return globalThis.oreja.canales.map((mirar) => {
      const datos = new Float32Array(mirar.frequencyBinCount);
      mirar.getFloatFrequencyData(datos);
      return [440, 1000].map((hz) => datos[Math.round(hz * 2048 / globalThis.oreja.sampleRate)]);
    });
  });
  const suena = async () => {
    const o = await oido();
    return o !== null && o[0][0] > -50 && o[1][1] > -50;
  };
  const callado = async () => {
    const o = await oido();
    return o === null || (o[0][0] < -80 && o[1][1] < -80);
  };
  const fps = async (ms) => {
    const antes = await page.evaluate(() => globalThis.nexus.fotogramas());
    await esperar(ms);
    return Math.round((await page.evaluate(() => globalThis.nexus.fotogramas()) - antes) * 1000 / ms);
  };

  comprobar(await hasta(() => page.evaluate(() => globalThis.nexus.pantallaViva)) !== null, 'se ve el PC');
  decir('sonido suena');

  console.log('Sin pedirlo');
  // La calidad empieza baja: se espera a que se asiente para poder comparar.
  await esperar(4_000);
  const fpsSin = await fps(3_000);
  comprobar(!dicho.some((l) => l.startsWith('SONIDO')), 'el PC no captura nada');
  comprobar(!(await recibido()).packetsReceived && !await encendido(), 'y no llega ni un paquete');

  console.log('Encendido');
  await pulsar();
  await avisa('Sonido encendido');
  const tarda = await hasta(suena);
  comprobar(tarda !== null && capturando(), `se oye a los ${tarda} ms`);
  await esperar(300);
  const o = await oido();
  await avisa('Está llegando el sonido');
  comprobar(o[0][0] > o[0][1] + 25 && o[1][1] > o[1][0] + 25,
    `cada tono por su lado (${o.flat().map(Math.round).join(' ')} dB)`);
  const [antes, fpsCon] = [await recibido(), await fps(3_000)];
  const luego = await recibido();
  const muestras = luego.totalSamplesReceived - antes.totalSamplesReceived;
  const inventadas = luego.concealedSamples - antes.concealedSamples;
  const kbps = Math.round((luego.bytesReceived - antes.bytesReceived) * 8 / 3_000);
  comprobar(inventadas / muestras < 0.03, `sin cortes (${(100 * inventadas / muestras).toFixed(1)} % rellenado), a ${kbps} kbps`);
  comprobar(fpsCon > fpsSin * 0.85, `la imagen va igual (${fpsSin} fps sin sonido, ${fpsCon} con el)`);

  console.log('Silencios');
  const retrasos = [];
  for (let n = 0; n < 4; n += 1) {
    decir('sonido calla');
    comprobar(await hasta(callado) !== null, 'el PC se calla y aqui tambien');
    await esperar(400);
    const quieto = (await recibido()).packetsReceived;
    await esperar(800);
    if ((await recibido()).packetsReceived !== quieto) comprobar(false, 'callado no debe enviar nada');
    decir('sonido suena');
    // Se mira dentro de la pagina, para no contar lo que tarda preguntarle.
    retrasos.push(await page.evaluate(async () => {
      const [t0, mirar] = [performance.now(), globalThis.oreja.canales[0]];
      const datos = new Float32Array(512);
      while (performance.now() - t0 < 5_000) {
        mirar.getFloatTimeDomainData(datos);
        if (datos.some((d) => Math.abs(d) > 0.05)) return Math.round(performance.now() - t0);
        await new Promise((r) => setTimeout(r, 5));
      }
      return Infinity;
    }));
  }
  comprobar(Math.max(...retrasos) < 400, `cada vez que vuelve se oye enseguida (${retrasos.join(', ')} ms)`);

  console.log('Se cambia de altavoces');
  const abiertas = dicho.filter((l) => l === 'SONIDO empieza').length;
  decir('sonido cambia');
  await hasta(() => dicho.filter((l) => l === 'SONIDO empieza').length > abiertas);
  comprobar(await hasta(suena) !== null && await encendido(), 'se sigue oyendo');

  console.log('Vuelve tras un corte');
  await page.evaluate(() => {
    const pc = globalThis.conexiones.at(-1);
    pc.close();
    pc.onconnectionstatechange();
  });
  comprobar(await hasta(() => page.evaluate(() => document.body.classList.contains('volviendo'))) !== null, 'se pierde');
  comprobar(await hasta(suena, 20_000) !== null && await encendido(), 'y se oye otra vez sin tocar nada');

  console.log('Apagado');
  await pulsar();
  await avisa('Sonido apagado');
  comprobar(await hasta(() => !capturando()) !== null && !await encendido(), 'el PC deja de capturar');

  console.log('Encendido sin que suene nada en el PC');
  decir('sonido calla');
  await esperar(300);
  await pulsar();
  await avisa('no suena nada en el PC');
  comprobar(await encendido(), 'y sigue encendido, para cuando suene');
  await pulsar();
  await hasta(() => !capturando());

  console.log('Lo que no puede ser');
  decir('sonido falta');
  await pulsar();
  await avisa('no tiene ninguna salida de sonido');
  comprobar(!await encendido(), 'y el boton vuelve a apagado');
  decir('sonido suena');
  await pulsar();
  comprobar(await hasta(suena) !== null, 'al volver a pedirlo, se oye');
  decir('solo-ver-y-tocar');
  await avisa('no deja a este dispositivo');
  comprobar(await hasta(() => !capturando()) !== null && !await encendido(), 'sin permiso se corta al momento');
  await esperar(300);
  await pulsar();
  await hasta(async () => !await encendido());
  comprobar(!await encendido() && !capturando(), 'y no se puede volver a encender');
  comprobar(await page.evaluate(() => globalThis.nexus.pantallaViva), 'se sigue viendo');

  comprobar(errores.length === 0, `sin errores en la pagina ${errores.join(' | ')}`);
} finally {
  await navegador.close();
  host.kill('SIGKILL');
  servidor.close();
}

console.log(fallos.length ? `\nFallan ${fallos.length} comprobaciones.` : '\nSe oye el PC.');
process.exit(fallos.length ? 1 : 0);

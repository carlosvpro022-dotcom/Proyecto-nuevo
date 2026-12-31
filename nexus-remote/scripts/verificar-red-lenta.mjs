// La parte de `verificar-red-lenta.sh` que corre dentro de la red aparte.
//
// El host pinta la hora en la pantalla que envía. Aquí se lee de la imagen ya
// decodificada, así que el retraso medido es el de verdad: capturar, codificar, la
// cola de la red, decodificar y pintar.

import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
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
const mediana = (lista) => [...lista].sort((a, b) => a - b)[Math.floor(lista.length / 2)] ?? NaN;
const fallos = [];
const comprobar = (bien, texto) => {
  console.log(`  ${bien ? 'ok  ' : 'MAL '} ${texto}`);
  if (!bien) fallos.push(texto);
};

/** Lo que cabe por la red desde ahora, en Mbps. */
let puesta = 'add';
const red = (mbps) => {
  execFileSync('tc', ['qdisc', puesta, 'dev', 'lo', 'root', 'tbf',
    'rate', `${mbps}mbit`, 'burst', '16kb', 'latency', '400ms']);
  puesta = 'change';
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

const GRANDE = 100 * 1024 * 1024;
const carpeta = await mkdtemp(join(tmpdir(), 'nexus-red-'));
await writeFile(join(carpeta, 'grande.bin'), '');
await truncate(join(carpeta, 'grande.bin'), GRANDE);

red(50);
const host = spawn(join(RAIZ, 'target/debug/examples/host_de_pruebas'), [], {
  env: {
    ...process.env,
    NEXUS_PRUEBAS_TEXTO: '1',
    RUST_LOG: 'warn,nexus=info,nexus_windows_host::runtime=debug',
  },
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
  for (let i = 0; i < 300; i += 1) {
    const linea = dicho.find((l) => l.startsWith(tipo));
    if (linea) return linea.slice(tipo.length).trim();
    await esperar(100);
  }
  throw new Error(`el host no dijo ${tipo}`);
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

  /** Mira la imagen durante unos segundos. */
  const mirar = async (segundos) => {
    const visto = await page.evaluate(async (ms) => {
      const video = document.querySelector('video');
      const lienzo = document.createElement('canvas');
      lienzo.width = 16;
      lienzo.height = 1;
      const ctx = lienzo.getContext('2d', { willReadFrequently: true });
      const retrasos = [];
      const bytes = async () => {
        for (const s of (await globalThis.nexus.diagnostico()).pistas) {
          if (s.type === 'inbound-rtp' && s.kind === 'video') return s.bytesReceived;
        }
        return 0;
      };
      const [f0, b0, t0] = [await globalThis.nexus.fotogramas(), await bytes(), performance.now()];
      let [anterior, ultimaNueva, parada] = [-1, t0, 0];
      while (performance.now() - t0 < ms) {
        const { videoWidth: w, videoHeight: h } = video;
        ctx.drawImage(video, 0, h / 60, w, h / 40, 0, 0, 16, 1);
        const pixeles = ctx.getImageData(0, 0, 16, 1).data;
        let hora = 0;
        for (let i = 0; i < 16; i += 1) if (pixeles[i * 4] > 127) hora |= 1 << i;
        const ahora = performance.now();
        if (hora !== anterior) {
          retrasos.push((Date.now() - hora) & 0xffff);
          parada = Math.max(parada, ahora - ultimaNueva);
          [anterior, ultimaNueva] = [hora, ahora];
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      const s = (performance.now() - t0) / 1000;
      parada = Math.max(parada, performance.now() - ultimaNueva);
      return {
        retrasos,
        parada: Math.round(parada),
        fps: Math.round(((await globalThis.nexus.fotogramas()) - f0) / s),
        mbps: ((await bytes()) - b0) * 8 / s / 1e6,
        ancho: video.videoWidth,
      };
    }, segundos * 1000);
    const { retrasos, ...lo } = visto;
    return { ...lo, retraso: mediana(retrasos) };
  };
  const contar = (nombre, v) => console.log(
    `       ${nombre}: ${v.fps} fps, ${v.ancho} px, ${v.mbps.toFixed(1)} Mbps, `
    + `${v.retraso} ms de retraso, ${v.parada} ms la pausa mas larga`);

  /** Lo marcados que estan los bordes del texto en la imagen que se ve. */
  const nitidez = () => page.evaluate(() => {
    const video = document.querySelector('video');
    const lienzo = document.createElement('canvas');
    [lienzo.width, lienzo.height] = [640, 640];
    const ctx = lienzo.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, video.videoHeight / 9, video.videoWidth / 2, video.videoHeight * 8 / 9, 0, 0, 640, 640);
    const { data } = ctx.getImageData(0, 0, 640, 640);
    let suma = 0;
    for (let i = 4; i < data.length; i += 4) suma += (data[i] - data[i - 4]) ** 2;
    return Math.round(suma / 640 / 640);
  });
  /** Para la pantalla y mira si lo quieto se acaba viendo mejor. */
  const parar = async () => {
    host.stdin.write('quieta\n');
    const pasos = [];
    for (let i = 0; i < 9; i += 1) {
      await esperar(400);
      pasos.push(await nitidez());
    }
    // Lo que tarda en acabar de llegar depende de la red y del equipo. Lo que no puede
    // pasar es que siga gastando.
    const gastos = [];
    while (gastos.length < 12 && !(gastos.at(-1) < 0.05 && gastos.at(-2) < 0.05)) {
      gastos.push((await mirar(1)).mbps);
    }
    console.log(`       nitidez al pararse: ${pasos.join(' ')}`);
    console.log(`       y gasta, segundo a segundo: ${gastos.map((g) => g.toFixed(2)).join(' ')} Mbps`);
    return { pasos, gastos };
  };

  console.log('Red buena');
  await mirar(3);
  const buena = await mirar(4);
  contar('50 Mbps', buena);
  comprobar(buena.ancho === 1280, 'la imagen va entera');

  console.log('Se descarga un archivo a 20 Mbps');
  red(20);
  host.stdin.write(`compartir ${JSON.stringify([['Carpeta', carpeta]])}\n`);
  await esperar(500);
  // Aqui el puntero es un raton y el menu lo abre el boton.
  await page.evaluate(() => document.querySelector('#ver-archivos').click());
  await page.locator('#archivos li button').first().click();
  await page.locator('#archivos li button', { hasText: 'grande.bin' }).click();
  const baja = await mirar(6);
  const parte = await page.locator('#archivos progress').evaluate((b) => b.value);
  contar('mientras', baja);
  comprobar(baja.fps >= 10 && baja.retraso < 400 && baja.parada < 1000,
    `la imagen no se para (${baja.parada} ms la pausa mas larga)`);
  comprobar(parte * GRANDE > 1e6, `y el archivo avanza (${(parte * GRANDE / 6e6).toFixed(1)} MB/s)`);
  await page.locator('#archivos-cerrar').click();

  // El sonido, desde aqui hasta el final: lo que se rellena es lo que se oye cortado.
  const sonido = () => page.evaluate(async () => (await globalThis.nexus.diagnostico()).pistas
    .find((p) => p.type === 'inbound-rtp' && p.kind === 'audio'));
  host.stdin.write('sonido suena\n');
  await page.evaluate(() => document.querySelector('#oir').click());
  await esperar(1_000);

  for (const mbps of [5, 1]) {
    console.log(`La red baja a ${mbps} Mbps`);
    red(mbps);
    contar('al bajar', await mirar(4));
    const s0 = await sonido();
    const v = await mirar(6);
    const s1 = await sonido();
    contar('despues', v);
    comprobar(v.retraso < 400, `lo que se ve es de hace ${v.retraso} ms`);
    comprobar(v.fps >= 10, `y sigue moviendose (${v.fps} fps)`);
    const de = (que) => s1[que] - s0[que];
    const cortado = 100 * de('concealedSamples') / de('totalSamplesReceived');
    const espera = 1000 * de('jitterBufferDelay') / de('jitterBufferEmittedCount');
    // Al tantear cuanto cabe se forma cola un momento, y ahi pierde un trozo.
    comprobar(cortado < 10, `el sonido sigue (${cortado.toFixed(1)} % rellenado, `
      + `${Math.round(de('bytesReceived') * 8 / 6_000)} kbps, ${Math.round(espera)} ms de colchon)`);
  }
  await page.evaluate(() => document.querySelector('#oir').click());
  const { pasos, gastos } = await parar();
  // Reducida se queda en unos 950, y entera y sin comprimir pasa de 5600. En un equipo
  // lento salen menos imagenes, y a veces ya cabia entera mientras se movia.
  comprobar(pasos.at(-1) > 4_000, `al pararse, se ve entera y nitida (${pasos[0]} -> ${pasos.at(-1)})`);
  comprobar(gastos.length < 10, `y quieta deja de gastar (a los ${gastos.length + 2} s, como mucho)`);
  host.stdin.write('mover\n');
  const otra = await mirar(3);
  contar('al moverse otra vez', otra);
  // El tamano da igual: si lo que se mueve cabe entero, mejor.
  comprobar(otra.fps >= 10 && otra.retraso < 400 && otra.parada < 1000,
    `vuelve a moverse sin atascarse (${otra.parada} ms de pausa)`);

  console.log('La red vuelve');
  red(50);
  let vuelta = 0;
  for (let v = {}; v.ancho !== 1280 || v.mbps < buena.mbps * 0.7;) {
    if (vuelta >= 40) break;
    v = await mirar(4);
    vuelta += 4;
    contar(`a los ${vuelta} s`, v);
  }
  comprobar(vuelta < 40, `la calidad vuelve sola en ${vuelta} s`);
} finally {
  await navegador.close();
  servidor.close();
  await rm(carpeta, { recursive: true });
  host.kill('SIGKILL');
  const { NEXUS_REGISTRO: archivo } = process.env;
  if (archivo) writeFileSync(archivo, registro.join(''));
  else if (fallos.length) console.log(registro.join('').split('\n').slice(-80).join('\n'));
}
if (fallos.length) process.exit(1);
console.log('\nLa imagen se adapta a la red.');

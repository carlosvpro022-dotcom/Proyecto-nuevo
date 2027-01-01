// Comprueba el cliente web contra un host de verdad, en un navegador de verdad.
//
// Lo que se ejecuta aqui: el servidor de senalizacion real, el bucle real del
// host y Chromium abriendo la pagina. La pagina genera su clave Ed25519, abre el
// enlace de emparejamiento, ensena su huella, y una vez autorizada pide sesion,
// firma la atadura, pide la pantalla y la muestra.
//
// Lo unico que no es real son los pixeles del PC: la captura solo funciona en
// Windows, asi que el host de pruebas usa un capturador sintetico.
//
// La persona delante del PC la hace este guion, dandole al host las mismas
// ordenes que dan los botones del panel.
//
// Se comprueba tambien lo que NO tiene que pasar: que un navegador sin emparejar
// no entra, que uno rechazado tampoco, y que si la identidad del PC no cuadra no
// sale ni una tecla.
//
// Uso: node scripts/verificar-cliente-web.mjs
//   Las capturas quedan en target/capturas-cliente-web.

import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';

// Playwright puede estar en el proyecto o instalado de forma global. Se busca
// en los mismos sitios que `verificar-panel.mjs`, por el mismo motivo: exigir
// una instalacion concreta es lo que hace fallar este guion en otra maquina.
function cargarChromium() {
  const require = createRequire(import.meta.url);
  for (const candidato of [
    'playwright',
    'playwright-core',
    '/opt/node22/lib/node_modules/playwright',
    '/opt/node-tools/node_modules/playwright',
  ]) {
    try {
      return require(candidato).chromium;
    } catch {
      // Se prueba el siguiente.
    }
  }
  throw new Error('no se encontro Playwright. Instalelo con: npm install -D playwright');
}

const chromium = cargarChromium();

const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'apps/web-client/dist');
const CAPTURAS = join(RAIZ, 'target/capturas-cliente-web');
const TOPE = 20_000;

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
};

/** Sirve la pagina construida en 127.0.0.1, que cuenta como contexto seguro. */
async function servirPagina() {
  const servidor = createServer(async (peticion, respuesta) => {
    const ruta = (peticion.url ?? '/').split('?')[0];
    const archivo = join(DIST, ruta === '/' ? 'index.html' : ruta);
    try {
      const cuerpo = await readFile(archivo);
      respuesta.writeHead(200, { 'content-type': TIPOS[extname(archivo)] ?? 'application/octet-stream' });
      respuesta.end(cuerpo);
    } catch {
      respuesta.writeHead(404).end('no esta');
    }
  });
  await new Promise((r) => servidor.listen(0, '127.0.0.1', r));
  return { servidor, base: `http://127.0.0.1:${servidor.address().port}` };
}

/** Arranca el host de pruebas y espera su linea de presentacion. */
function arrancarHost() {
  // Se compila antes y se arranca el binario directamente: matar a `cargo run`
  // deja vivo al host que lanzo.
  const proceso = spawn(
    join(RAIZ, 'target/debug/examples/host_de_pruebas'),
    [],
    {
      cwd: RAIZ,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const registro = [];
  /** Ordenes de raton y teclado que llegaron al host. */
  const entrada = [];
  /** Lo que saldria en la pantalla del PC, por tipo. */
  const avisos = { ENLACE: [], PIDE: [], LLAMA: [] };
  proceso.stderr.on('data', (trozo) => registro.push(String(trozo)));

  const presentacion = new Promise((resolver, rechazar) => {
    let pendiente = '';
    const plazo = setTimeout(() => {
      rechazar(new Error(`el host no se presento en 30 s\n${registro.join('')}`));
    }, 30_000);
    proceso.stdout.on('data', (trozo) => {
      pendiente += String(trozo);
      const lineas = pendiente.split('\n');
      pendiente = lineas.pop();
      for (const linea of lineas) {
        const [tipo] = linea.split(' ', 1);
        const resto = linea.slice(tipo.length + 1);
        if (tipo === 'ENTRADA') {
          entrada.push(resto);
        } else if (tipo in avisos) {
          avisos[tipo].push(resto);
        } else {
          clearTimeout(plazo);
          resolver(JSON.parse(linea));
        }
      }
    });
    proceso.on('exit', (codigo) => {
      clearTimeout(plazo);
      rechazar(new Error(`el host termino con codigo ${codigo}\n${registro.join('')}`));
    });
  });

  /** Espera el siguiente aviso de ese tipo. */
  const aviso = async (tipo) => {
    if (!(await esperarHasta(() => avisos[tipo].length > 0))) {
      throw new Error(`el PC no mostro ${tipo}`);
    }
    return avisos[tipo].shift();
  };
  const ordenar = (orden) => proceso.stdin.write(`${orden}\n`);

  return { proceso, presentacion, registro, entrada, avisos, aviso, ordenar };
}

/**
 * Pregunta cada poco hasta que se cumpla o se acabe el plazo.
 *
 * No se usa `page.waitForFunction` con una funcion asincrona: Playwright no
 * espera su promesa, y una promesa siempre es "verdadera", asi que la condicion
 * se da por cumplida al instante. Este guion estuvo midiendo milisegundos
 * despues de conectar y culpando al host de lo que aun no habia tenido tiempo
 * de ocurrir.
 */
async function esperarHasta(condicion, tope = TOPE) {
  const limite = Date.now() + tope;
  while (Date.now() < limite) {
    if (await condicion()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

const fallos = [];
const comprobar = (condicion, texto) => {
  console.log(`  ${condicion ? 'ok  ' : 'MAL '} ${texto}`);
  if (!condicion) fallos.push(texto);
};

const identidadDe = async (page) => {
  await page.waitForFunction(() => Boolean(globalThis.nexus?.identidad));
  return page.evaluate(() => globalThis.nexus.identidad);
};
const errorDe = (page) => page.evaluate(() => globalThis.nexus?.error ?? null);
const enlace = (base, { url, host_id, clave }) =>
  // El parametro solo sirve para que cada visita sea una carga completa: si solo
  // cambia lo de detras de la almohadilla, el navegador no recarga.
  `${base}/?v=${Math.random()}#${new URLSearchParams({ servidor: url, host: host_id, clave })}`;

/** El enlace del QR, abierto contra la pagina que sirve este guion. */
const enlaceDelQr = async (base) => {
  host.ordenar('emparejar');
  return `${base}/?v=${Math.random()}${new URL(await host.aviso('ENLACE')).hash}`;
};

/** Hace algo en la pagina y espera a que el host reciba lo esperado, en orden. */
async function comprobarEntrada(nombre, accion, esperado) {
  const desde = host.entrada.length;
  await accion();
  const contiene = () => {
    let i = 0;
    for (const linea of host.entrada.slice(desde)) {
      if (i < esperado.length && esperado[i].test(linea)) i += 1;
    }
    return i === esperado.length;
  };
  const llego = await esperarHasta(contiene, 3_000);
  comprobar(llego, llego ? nombre : `${nombre}: llego ${JSON.stringify(host.entrada.slice(desde))}`);
}

/** Brillo medio de lo que se ve, para saber que hay imagen y que cambia. */
const brillo = (page) =>
  page.evaluate(() => {
    const v = document.querySelector('video');
    if (!v.videoWidth) return 0;
    const lienzo = document.createElement('canvas');
    lienzo.width = 16;
    lienzo.height = 9;
    const ctx = lienzo.getContext('2d');
    ctx.drawImage(v, 0, 0, 16, 9);
    const d = ctx.getImageData(0, 0, 16, 9).data;
    return d.reduce((suma, valor, i) => (i % 4 === 3 ? suma : suma + valor), 0) / (16 * 9 * 3);
  });

let host;
let paginaServida;
let browser;

try {
  execFileSync('cargo', ['build', '-q', '-p', 'nexus-windows-host', '--example', 'host_de_pruebas'], {
    cwd: RAIZ,
    stdio: 'inherit',
  });
  paginaServida = await servirPagina();
  browser = await chromium.launch({ args: ['--no-sandbox'] });
  const { base } = paginaServida;
  const opciones = { viewport: { width: 1024, height: 700 }, hasTouch: true };
  const contexto = await browser.newContext(opciones);
  // Para poder cortar desde aqui el enlace con el servidor, como lo cortaria la
  // red: la pagina no sabe que se mira.
  await contexto.addInitScript(() => {
    globalThis.WebSocket = class extends WebSocket {
      constructor(...datos) {
        super(...datos);
        globalThis.ultimoSocket = this;
      }
    };
  });
  const page = await contexto.newPage();
  page.setDefaultTimeout(TOPE);
  page.on('pageerror', (e) => comprobar(false, `error en la pagina: ${e.message}`));

  console.log('Identidad');
  await page.goto(base);
  const identidad = await identidadDe(page);
  comprobar(/^[0-9a-f-]{36}$/.test(identidad.dispositivoId), 'el navegador se da un identificador');
  comprobar(identidad.clavePublicaHex.length === 64, 'y una clave publica Ed25519');
  const tamano = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 664 });
  const tapados = await page.evaluate(() => {
    const pasos = document.querySelector('#pasos');
    pasos.append(...Array.from({ length: 12 }, () => pasos.firstElementChild.cloneNode(true)));
    return ['#tarjeta h1', '#conectar'].filter((selector) => {
      const pieza = document.querySelector(selector);
      pieza.scrollIntoView({ block: 'nearest' });
      const { left, top, width, height } = pieza.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2) !== pieza;
    });
  });
  comprobar(tapados.length === 0, `en un iPhone de pie se llega a todo${tapados.map((t) => `; no a ${t}`)}`);
  await page.setViewportSize(tamano);
  host = arrancarHost();
  const pc = await host.presentacion;
  await mkdir(CAPTURAS, { recursive: true });

  console.log('Emparejamiento');
  await page.goto(await enlaceDelQr(base));
  comprobar(
    (await identidadDe(page)).clavePublicaHex === identidad.clavePublicaHex,
    'la identidad sobrevive a recargar la pagina',
  );
  const [huellaEnElPc, huellaCompleta] = (await host.aviso('PIDE')).split(' ');
  await page.locator('#emparejando').waitFor({ state: 'visible' });
  const huellaEnElMovil = (await page.locator('#huella').innerText()).trim();
  comprobar(huellaEnElMovil === huellaEnElPc, `las dos pantallas ensenan la misma huella (${huellaEnElPc})`);
  await page.screenshot({ path: join(CAPTURAS, 'emparejar.png') });
  await new Promise((r) => setTimeout(r, 500));
  comprobar(host.avisos.LLAMA.length === 0, 'y sin que nadie lo autorice no pasa de ahi');
  host.ordenar(`autorizar ${huellaCompleta}`);

  console.log('Pantalla');
  await host.aviso('LLAMA');
  comprobar(!page.url().includes('emparejar'), 'autorizado, se conecta solo y olvida el enlace');
  comprobar((await page.evaluate(() => globalThis.nexus.fotogramas())) === 0,
    'pero no ve nada hasta que aceptan en el PC');
  comprobar(await page.locator('#conectar').isDisabled(),
    'y mientras tanto no se puede pulsar Conectar otra vez, que anularia la peticion');
  host.ordenar('aceptar');
  const fotogramas = () => page.evaluate(() => globalThis.nexus.fotogramas());
  const hayImagen = await esperarHasta(async () => (await fotogramas()) > 0);
  comprobar(hayImagen, 'el navegador decodifica la pantalla del PC');
  if (!hayImagen) {
    // Dos fallos que se parecen: que no lleguen bytes (red) y que lleguen y no
    // se decodifiquen (codec). Esto los separa.
    console.log(JSON.stringify(await page.evaluate(() => globalThis.nexus.diagnostico()), null, 2));
    throw new Error('sin imagen no hay nada mas que comprobar');
  }
  const antes = await fotogramas();
  const vistos = new Set();
  const t0 = Date.now();
  while (Date.now() - t0 < 3_000) {
    vistos.add(Math.round(await brillo(page)));
    await new Promise((r) => setTimeout(r, 100));
  }
  const ritmo = ((await fotogramas()) - antes) / ((Date.now() - t0) / 1000);
  comprobar(ritmo > 15, `y sigue llegando (${ritmo.toFixed(0)} fotogramas por segundo)`);
  comprobar(vistos.size > 5, 'la imagen cambia cuando cambia la del PC');

  console.log('Raton, dedo y teclado');
  const caja = await page.locator('video').boundingBox();
  const centro = [caja.x + caja.width / 2, caja.y + caja.height / 2];
  const enElCentro = /^MoveCursor \{ x: (639|640), y: (359|360) \}/;
  const izquierdo = (estado) => new RegExp(`Button \\{ button: Left, state: ${estado}`);
  await comprobarEntrada('un clic en el centro es un clic en el centro del PC',
    () => page.mouse.click(...centro), [enElCentro, izquierdo('Down'), izquierdo('Up')]);
  await comprobarEntrada('el boton derecho es el derecho',
    () => page.mouse.click(...centro, { button: 'right' }), [/button: Right, state: Down/, /button: Right, state: Up/]);
  await comprobarEntrada('soltar fuera de la imagen tambien suelta', async () => {
    await page.mouse.move(...centro);
    await page.mouse.down();
    await page.mouse.move(caja.x + 200, 5, { steps: 5 });
    await page.mouse.up();
  }, [izquierdo('Down'), /^MoveCursor .* y: 0 /, izquierdo('Up')]);
  await comprobarEntrada('la rueda desplaza hacia abajo',
    async () => {
      await page.mouse.move(...centro);
      await page.mouse.wheel(0, 120);
    }, [/^Scroll .*y: -3 /]);
  await comprobarEntrada('tocar con el dedo es un clic',
    () => page.touchscreen.tap(...centro), [enElCentro, izquierdo('Down'), izquierdo('Up')]);
  const cdp = await contexto.newCDPSession(page);
  const dedos = (type, ...puntos) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: puntos.map(([x, y], id) => ({ x, y, id })),
  });
  // El dedo no cae dos veces en el mismo punto, y Windows exige que si.
  const antesDelDoble = host.entrada.length;
  await comprobarEntrada('dos toques seguidos son un doble clic en el mismo punto', async () => {
    await new Promise((r) => setTimeout(r, 600));
    for (const d of [0, 12]) {
      await dedos('touchStart', [centro[0] + d, centro[1] + d]);
      await dedos('touchEnd');
    }
  }, [enElCentro, izquierdo('Down'), izquierdo('Up'), izquierdo('Down'), izquierdo('Up')]);
  await new Promise((r) => setTimeout(r, 600));
  const sitios = host.entrada.slice(antesDelDoble).filter((l) => /^MoveCursor/.test(l));
  comprobar(sitios.every((l) => enElCentro.test(l)), `y no se mueve entre uno y otro (${sitios.length} ordenes)`);
  const antesDeSeparados = host.entrada.length;
  for (const d of [0, 60]) {
    await dedos('touchStart', [centro[0] + d, centro[1]]);
    await dedos('touchEnd');
  }
  comprobar(await esperarHasta(async () => host.entrada.slice(antesDeSeparados)
    .some((l) => /^MoveCursor/.test(l) && !enElCentro.test(l))), 'dos toques en sitios distintos siguen siendo dos clics');
  await comprobarEntrada('mantener el dedo es el boton derecho', async () => {
    await dedos('touchStart', centro);
    await new Promise((r) => setTimeout(r, 700));
    await dedos('touchEnd');
  }, [enElCentro, /button: Right, state: Down/, /button: Right, state: Up/]);
  const antesDeDosDedos = host.entrada.length;
  await comprobarEntrada('dos dedos hacia arriba desplazan hacia abajo', async () => {
    const [x, y] = centro;
    await dedos('touchStart', [x, y]);
    await dedos('touchStart', [x, y], [x + 60, y]);
    for (let i = 1; i <= 6; i += 1) await dedos('touchMove', [x, y - 20 * i], [x + 60, y - 20 * i]);
    await dedos('touchEnd');
  }, [/^Scroll .*y: -\d/]);
  // Un clic de mas llegaria al levantar los dedos: se le da tiempo a aparecer.
  await new Promise((r) => setTimeout(r, 500));
  const conDosDedos = host.entrada.slice(antesDeDosDedos);
  comprobar(!conDosDedos.some((l) => /^Button/.test(l)), `y no hacen clic (${conDosDedos.length} ordenes)`);

  await page.setViewportSize({ width: 390, height: 664 });
  comprobar(await esperarHasta(async () => /\d+ fps$/.test(await page.locator('#estado').innerText())),
    `arriba se ve a que ritmo llega (${await page.locator('#estado').innerText()})`);
  const imagenEn = () => page.evaluate(() => {
    const v = document.querySelector('video');
    const { left, top, width, height } = v.getBoundingClientRect();
    const escala = Math.min(width / v.videoWidth, height / v.videoHeight);
    const [ancho, alto] = [v.videoWidth * escala, v.videoHeight * escala];
    return { x: left + (width - ancho) / 2, y: top + (height - alto) / 2, ancho, alto };
  });
  const fotograma = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const conDos = async (desde, hasta) => {
    await dedos('touchStart', desde[0]);
    await dedos('touchStart', ...desde);
    for (let i = 1; i <= 8; i += 1) {
      await dedos('touchMove', ...desde.map(([x, y], n) => [
        x + ((hasta[n][0] - x) * i) / 8, y + ((hasta[n][1] - y) * i) / 8]));
      await fotograma();
    }
    await dedos('touchEnd');
    await fotograma();
  };
  await fotograma();
  const normal = await imagenEn();
  const escenario = await page.locator('#escenario').boundingBox();
  comprobar(escenario.height > 560, `de pie, casi todo el alto es para la pantalla (${escenario.height} de 664)`);
  const [mx, my] = [195, escenario.y + escenario.height / 2];
  const antesDeAmpliar = host.entrada.length;
  // Los dos dedos caen en las bandas negras: de pie, la imagen es una tira.
  await conDos([[mx, my - 130], [mx, my + 130]], [[mx, my - 260], [mx, my + 260]]);
  const ampliada = await imagenEn();
  comprobar(ampliada.ancho > normal.ancho * 1.6, `separar dos dedos amplia (x${(ampliada.ancho / normal.ancho).toFixed(1)})`);
  comprobar(Math.abs(ampliada.x + ampliada.ancho / 2 - mx) < 3, 'alrededor de donde estan los dedos');
  await conDos([[mx - 40, my], [mx + 40, my]], [[mx + 40, my], [mx + 120, my]]);
  comprobar(await page.evaluate(() => getComputedStyle(document.querySelector('video')).transform) === 'none',
    'y lo hace cambiando lo que mide, no con un transform');
  const movida = await imagenEn();
  comprobar(Math.abs(movida.x - ampliada.x - 80) < 3 && movida.ancho === ampliada.ancho, 'con ella ampliada, dos dedos mueven la vista');
  await conDos([[mx - 100, my], [mx - 20, my]], [[mx + 100, my], [mx + 180, my]]);
  await conDos([[mx - 100, my], [mx - 20, my]], [[mx + 100, my], [mx + 180, my]]);
  comprobar(Math.abs((await imagenEn()).x) < 1, 'sin pasarse del borde');
  await new Promise((r) => setTimeout(r, 300));
  const mientras = host.entrada.slice(antesDeAmpliar).filter((l) => /^(Button|MoveCursor)/.test(l));
  comprobar(mientras.length === 0, `y nada de eso toca el PC (${mientras.length} ordenes)`);
  await page.screenshot({ path: join(CAPTURAS, 'ampliada.png') });
  const ahora = await imagenEn();
  const [tx, ty] = [100, Math.round(my)];
  const x = Math.round(((tx - ahora.x) / ahora.ancho) * 1280);
  const y = Math.round(((ty - ahora.y) / ahora.alto) * 720);
  await comprobarEntrada('tocar en la imagen ampliada es tocar lo que se ve', () => page.touchscreen.tap(tx, ty), [
    new RegExp(`^MoveCursor \\{ x: (${x - 1}|${x}|${x + 1}), y: (${y - 1}|${y}|${y + 1}) \\}`), izquierdo('Down'), izquierdo('Up')]);
  await comprobarEntrada('al llegar al borde, dos dedos vuelven a desplazar el PC',
    () => conDos([[mx - 40, my + 100], [mx + 40, my + 100]], [[mx - 40, my - 150], [mx + 40, my - 150]]), [/^Scroll .*y: -\d/]);
  await conDos([[mx, my - 250], [mx, my + 250]], [[mx, my - 60], [mx, my + 60]]);
  comprobar(Math.abs((await imagenEn()).ancho - normal.ancho) < 1, 'juntar los dedos la devuelve a su tamano');
  const antesDeLosBotones = host.entrada.length;
  await page.tap('#ampliar');
  await page.tap('#ampliar');
  await fotograma();
  comprobar((await imagenEn()).ancho > normal.ancho * 2, 'el boton + tambien amplia');
  comprobar((await page.locator('#estado').innerText()).includes('×'), 'y arriba dice cuanto');
  await page.screenshot({ path: join(CAPTURAS, 'botones.png') });
  await page.tap('#reducir');
  await page.tap('#reducir');
  await fotograma();
  comprobar(Math.abs((await imagenEn()).ancho - normal.ancho) < 1, 'y el boton - la devuelve a su tamano');
  await new Promise((r) => setTimeout(r, 300));
  const deLosBotones = host.entrada.slice(antesDeLosBotones).filter((l) => /^(Button|MoveCursor|Scroll)/.test(l));
  comprobar(deLosBotones.length === 0, `sin tocar el PC (${deLosBotones.length} ordenes)`);
  await page.setViewportSize(tamano);
  await fotograma();
  await page.mouse.click(...centro);
  await comprobarEntrada('el texto llega como texto, con su ñ y sus espacios', async () => {
    await page.keyboard.type(' a');
    await page.keyboard.insertText('ñ€');
  }, [/^Text \{ text: " " \}/, /^Text \{ text: "a" \}/, /^Text \{ text: "ñ€" \}/]);
  await comprobarEntrada('los atajos llegan enteros',
    () => page.keyboard.press('Control+KeyC'), [/^Chord .*ctrl: true.*KeyCode\("KeyC"\)/]);
  await comprobarEntrada('y las teclas sin texto, por su nombre', async () => {
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowLeft');
  }, [/"Backspace"/, /"Enter"/, /"ArrowLeft"/]);

  await page.screenshot({ path: join(CAPTURAS, 'cliente-web.png') });
  const pasos = await page.evaluate(() => globalThis.nexus.pasos);
  await writeFile(join(CAPTURAS, 'pasos.txt'), `${pasos.join('\n')}\n`);

  host.ordenar('raton no');
  await new Promise((r) => setTimeout(r, 200));
  await page.touchscreen.tap(...centro);
  comprobar(await esperarHasta(async () => (await page.locator('#aviso').innerText()).includes('no deja mover')),
    'si Windows no acepta el raton, se dice');
  host.ordenar('raton si');

  console.log('Sin servidor');
  await page.evaluate(() => globalThis.ultimoSocket.close());
  comprobar(
    await esperarHasta(() => page.evaluate(() => globalThis.nexus.pasos.some((p) => /la sesion sigue/.test(p))), 5_000),
    'si se cae el servidor, el navegador lo cuenta y no cierra',
  );
  const alCaer = await fotogramas();
  await new Promise((r) => setTimeout(r, 2_000));
  const desdeLaCaida = (await fotogramas()) - alCaer;
  comprobar(desdeLaCaida > 20, `la pantalla sigue llegando (${desdeLaCaida} fotogramas en 2 s)`);
  await comprobarEntrada('y el raton sigue obedeciendo',
    () => page.mouse.click(...centro), [enElCentro, izquierdo('Down'), izquierdo('Up')]);

  await page.click('#desconectar');
  comprobar(await page.locator('#tarjeta').isVisible(), 'desconectar vuelve al principio');
  comprobar(await page.locator('#conectar').isEnabled(), 'y se puede volver a conectar');
  const acabadas = () => host.registro.join('').split('SessionEnded').length - 1;
  comprobar(await esperarHasta(() => acabadas() === 1, 2_000),
    'y el PC da la sesion por terminada, aunque no haya servidor que se lo diga');

  // Una pestana que se quedo abierta mientras cambiaba la version en el PC.
  await page.evaluate(() => { globalThis.antigua = true; });
  let preguntas = 0;
  const otraVersion = (ruta) => {
    if (ruta.request().resourceType() !== 'fetch') return ruta.continue();
    preguntas += 1;
    return ruta.fulfill({ contentType: 'text/html', body: '<script src="./assets/index-otra.js"></script>' });
  };
  await page.route(`${base}/**`, otraVersion);
  await page.click('#conectar');
  await host.aviso('LLAMA');
  comprobar(!(await page.evaluate(() => globalThis.antigua)) && preguntas === 1,
    'si el PC sirve otra version de la pagina, Conectar la recarga una vez y sigue');
  await page.unroute(`${base}/**`, otraVersion);
  host.ordenar('rechazar');
  await esperarHasta(async () => (await errorDe(page)) !== null);
  await page.evaluate(() => { globalThis.antigua = true; });
  await page.click('#conectar');
  await host.aviso('LLAMA');
  comprobar(await page.evaluate(() => globalThis.antigua), 'y si es la misma, no recarga');
  host.ordenar('aceptar');
  comprobar(await esperarHasta(async () => (await fotogramas()) > 0), 'se puede volver a entrar');
  await page.goto('about:blank');
  comprobar(await esperarHasta(() => acabadas() === 2, 2_000), 'cerrar la pagina acaba la sesion enseguida');

  console.log('Lo que no tiene que pasar');
  const recibidas = host.entrada.length;
  await page.goto(enlace(base, pc));
  await host.aviso('LLAMA');
  host.ordenar('rechazar');
  await esperarHasta(async () => (await errorDe(page)) !== null);
  comprobar(/rechazo la sesion/.test((await errorDe(page)) ?? ''),
    `si en el PC dicen que no, no entra (${await errorDe(page)})`);

  await page.goto(enlace(base, { ...pc, clave: identidad.clavePublicaHex }));
  await host.aviso('LLAMA');
  host.ordenar('aceptar');
  await esperarHasta(async () => (await errorDe(page)) !== null);
  comprobar(/identidad del PC no cuadra/.test((await errorDe(page)) ?? ''),
    `si la clave del PC no cuadra, se corta y se dice (${await errorDe(page)})`);
  await page.mouse.click(...centro);
  await page.keyboard.type('secreto');
  await new Promise((r) => setTimeout(r, 1_000));
  const despues = host.entrada.slice(recibidas).filter((l) => l !== 'soltar todo');
  comprobar(despues.length === 0, 'y no sale ni una tecla');

  const extrano = await (await browser.newContext(opciones)).newPage();
  await extrano.goto(enlace(base, pc));
  await esperarHasta(async () => (await errorDe(extrano)) !== null);
  comprobar(/rechazo la sesion/.test((await errorDe(extrano)) ?? ''), 'un navegador sin emparejar no entra');
  comprobar(!(await extrano.evaluate(() => globalThis.nexus.pantallaViva)), 'y no ve nada');
  comprobar(host.avisos.LLAMA.length === 0, 'ni molesta a quien este en el PC');

  const caducado = await enlaceDelQr(base);
  await extrano.goto(caducado);
  await host.aviso('PIDE');
  host.ordenar('no-coincide');
  await esperarHasta(async () => (await errorDe(extrano)) !== null);
  comprobar(/no se autorizo/.test((await errorDe(extrano)) ?? ''),
    `si la huella no coincide, no se empareja (${await errorDe(extrano)})`);
  await extrano.goto(caducado.replace(/v=[^#]*/, 'v=otra'));
  await esperarHasta(async () => (await errorDe(extrano)) !== null);
  comprobar(/no se autorizo/.test((await errorDe(extrano)) ?? '') && host.avisos.PIDE.length === 0,
    'y ese enlace ya no sirve ni para volver a pedirlo');

  console.log(`\n  capturas en ${CAPTURAS}`);
  if (fallos.length) console.log(`\n  registro del host:\n${host.registro.join('')}`);
} finally {
  await browser?.close();
  paginaServida?.servidor.close();
  host?.proceso.kill('SIGKILL');
}

if (fallos.length) {
  console.error(`\n${fallos.length} comprobacion(es) fallida(s).`);
  process.exit(1);
}
console.log('\nCliente web verificado contra un host real.');

// Comprueba el servidor alojado en el propio PC, con los programas que usa la
// persona: `configurar-servidor.ps1` e `iniciar-servidor.ps1`.
//
// Lo que se ejecuta aqui: esos dos guiones en PowerShell, Caddy con TLS, el
// servidor, el bucle real del host hablandole por dentro del PC, y Chromium
// entrando por el nombre publico. Se comprueba lo que decide si sirve: que se
// levanta solo cuando algo se cae y que, tras reiniciar el PC, se puede volver a
// entrar sin escribir el testigo ni emparejar otra vez.
//
// Lo que NO comprueba: Windows PowerShell 5.1, el cortafuegos de Windows, el
// router, DuckDNS y Let's Encrypt. Aqui el nombre acaba en `.localhost` y el
// certificado lo firma el propio Caddy.
//
// Uso (Linux, con los puertos 80, 443, 8443 y 51820 libres, y una linea
// "127.0.0.1 prueba.localhost" en /etc/hosts que haga de DNS):
//   node scripts/verificar-servidor-en-casa.mjs <pwsh> <caddy>

import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { lookup } from 'node:dns/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const cargar = (nombre) => {
  for (const c of [nombre, `/opt/node22/lib/node_modules/${nombre}`, `/opt/node-tools/node_modules/${nombre}`]) {
    try { return require(c); } catch { /* se prueba el siguiente */ }
  }
  throw new Error(`no se encontro ${nombre}`);
};
const { chromium } = cargar('playwright');

const [pwsh, caddy] = process.argv.slice(2).map((r) => resolve(r));
if (!pwsh || !caddy) throw new Error('uso: verificar-servidor-en-casa.mjs <pwsh> <caddy>');
const RAIZ = resolve(import.meta.dirname, '..');
// `verificar-dos-redes.sh` ejecuta esto con el navegador detras de otro router.
const DOS_REDES = Boolean(process.env.NEXUS_NAVEGADOR);
const NOMBRE = DOS_REDES ? 'casa.test' : 'prueba.localhost';
await lookup(NOMBRE).catch(() => {
  throw new Error(`falta la linea "127.0.0.1 ${NOMBRE}" en /etc/hosts`);
});
const carpeta = mkdtempSync(join(tmpdir(), 'nexus-casa-'));
const vivos = new Set();

const fallos = [];
const comprobar = (bien, texto) => {
  console.log(`  ${bien ? 'ok  ' : 'MAL '} ${texto}`);
  if (!bien) fallos.push(texto);
};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
async function hasta(condicion, tope = 20_000) {
  const limite = Date.now() + tope;
  while (Date.now() < limite) {
    if (await condicion()) return true;
    await dormir(100);
  }
  return false;
}

/** Lanza un programa y va guardando sus lineas. */
function lanzar(programa, args, env = {}) {
  const proceso = spawn(programa, args, { cwd: carpeta, env: { ...process.env, ...env } });
  vivos.add(proceso);
  proceso.on('exit', () => vivos.delete(proceso));
  const lineas = [];
  let pendiente = '';
  proceso.stdout.on('data', (t) => {
    const partes = (pendiente + t).split('\n');
    pendiente = partes.pop();
    lineas.push(...partes);
  });
  proceso.stderr.on('data', (t) => lineas.push(...String(t).split('\n').map((l) => `! ${l}`)));
  const espera = async (inicio, tope) => {
    let i = -1;
    await hasta(() => (i = lineas.findIndex((l) => l.startsWith(inicio))) >= 0, tope);
    if (i < 0) throw new Error(`no aparecio "${inicio}":\n${lineas.join('\n')}`);
    return lineas.splice(i, 1)[0].slice(inicio.length).trim();
  };
  return { proceso, lineas, espera, ordenar: (o) => proceso.stdin.write(`${o}\n`) };
}
const parar = async (p, senal = 'SIGTERM') => {
  p.proceso.kill(senal);
  await hasta(() => !vivos.has(p.proceso), 5_000);
};
const ps = (guion, ...args) => ['-NoProfile', '-File', join(carpeta, guion), ...args];
const iniciar = () => lanzar(pwsh, ps('iniciar-servidor.ps1', '-SinAplicacion'));
const host = (testigo, nombre = NOMBRE) => lanzar(join(RAIZ, 'target/debug/examples/host_de_pruebas'), [], {
  NEXUS_PRUEBAS_SERVIDOR: 'ws://127.0.0.1:8443/v1/signaling',
  NEXUS_PRUEBAS_DATOS: join(carpeta, 'datos-del-host'),
  ...(nombre ? { NEXUS_PRUEBAS_NOMBRE: nombre } : {}),
  ...(testigo ? { NEXUS_PRUEBAS_TESTIGO: testigo } : {}),
});
/** Los procesos de esta carpeta, para tirar uno como si se hubiera caido. */
const pidDe = (programa) =>
  readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => {
    try { return readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0')[0] === join(carpeta, programa); }
    catch { return false; }
  }).map(Number);
const salud = async () => {
  try { return (await fetch('http://127.0.0.1:8443/health')).ok; } catch { return false; }
};

let navegador;
try {
  execFileSync('cargo', ['build', '-q', '-p', 'nexus-signaling'], { cwd: RAIZ, stdio: 'inherit' });
  execFileSync('cargo', ['build', '-q', '-p', 'nexus-windows-host', '--example', 'host_de_pruebas'], { cwd: RAIZ, stdio: 'inherit' });
  for (const g of ['configurar', 'iniciar', 'comprobar']) {
    copyFileSync(join(RAIZ, `infrastructure/windows/${g}-servidor.ps1`), join(carpeta, `${g}-servidor.ps1`));
  }
  copyFileSync(join(RAIZ, 'target/debug/nexus-signaling'), join(carpeta, 'nexus-signaling.exe'));
  copyFileSync(caddy, join(carpeta, 'caddy.exe'));
  cpSync(join(RAIZ, 'apps/web-client/dist'), join(carpeta, 'web'), { recursive: true });

  console.log('Configurar');
  const salida = execFileSync(pwsh, ps('configurar-servidor.ps1', '-Nombre', NOMBRE, '-Puerto', '51820', '-SoloArchivos'), { encoding: 'utf8' });
  const testigo = /primera vez.*\n\s+(\S+)/.exec(salida)?.[1];
  comprobar(testigo?.length === 44, 'genera un testigo de 32 bytes');
  const enDisco = readdirSync(join(carpeta, 'datos')).map((a) => readFileSync(join(carpeta, 'datos', a), 'utf8'));
  comprobar(!enDisco.some((t) => t.includes(testigo)), 'que no queda en claro en ningun archivo');
  // Sin esto Caddy instalaria su autoridad de pruebas en esta maquina.
  const archivoCaddy = join(carpeta, 'datos/Caddyfile');
  writeFileSync(archivoCaddy, readFileSync(archivoCaddy, 'utf8').replace('admin off', 'admin off\n\tskip_install_trust\n\tlocal_certs'));

  console.log('Primera vez');
  let servidor = iniciar();
  comprobar(await hasta(salud), 'el servidor se pone en marcha');
  let pc = host(testigo);
  await pc.espera('{');
  navegador = await chromium.launch({ args: ['--no-sandbox'], executablePath: process.env.NEXUS_NAVEGADOR });
  const contexto = await navegador.newContext({ ignoreHTTPSErrors: true });
  const page = await contexto.newPage();
  page.on('pageerror', (e) => comprobar(false, `error en la pagina: ${e.message}`));
  pc.ordenar('emparejar');
  const enlace = await pc.espera('ENLACE ');
  comprobar(enlace.startsWith(`https://${NOMBRE}/#servidor=wss%3A%2F%2F${NOMBRE}%2F`),
    'el QR lleva el nombre publico aunque el PC use la direccion interna');
  let respuesta;
  await hasta(async () => { try { respuesta = await page.goto(enlace); return true; } catch { return false; } });
  const politica = respuesta.headers()['content-security-policy'] ?? '';
  comprobar(politica.includes(`wss://${NOMBRE};`) && !politica.includes('ws://127'),
    'la pagina solo puede hablar con este servidor');
  const [, huella] = (await pc.espera('PIDE ')).split(' ');
  pc.ordenar(`autorizar ${huella}`);
  await pc.espera('LLAMA ');
  pc.ordenar('aceptar');
  const fotogramas = () => page.evaluate(() => globalThis.nexus?.fotogramas() ?? 0);
  const hayImagen = await hasta(async () => (await fotogramas()) > 0);
  comprobar(hayImagen, 'el telefono ve la pantalla entrando por el nombre publico');
  if (!hayImagen) console.log(pc.lineas.filter((l) => !/rtc_/.test(l)).join('\n'), await page.evaluate(() => globalThis.nexus?.error));

  if (!DOS_REDES) {
    console.log('La prueba en el propio PC, sin nombre publico (iniciar.bat)');
    await parar(pc, 'SIGKILL');
    pc = host(null, null);
    await pc.espera('{');
    await pc.espera('! [host] Available');
    pc.ordenar('emparejar');
    const local = await contexto.newPage();
    await local.goto(await pc.espera('ENLACE '));
    comprobar(local.url().startsWith('http://127.0.0.1:8443/'), 'el enlace es el de este PC');
    pc.ordenar(`autorizar ${(await pc.espera('PIDE ')).split(' ')[1]}`);
    await pc.espera('LLAMA ');
    pc.ordenar('aceptar');
    const seVe = await hasta(async () => (await local.evaluate(() => globalThis.nexus?.fotogramas() ?? 0)) > 0, 10_000);
    comprobar(seVe, 'el navegador de este PC ve la pantalla');
    if (!seVe) {
      console.log(pc.lineas.join('\n'));
      console.log(await local.evaluate(async () => [globalThis.nexus.error, globalThis.nexus.pasos, JSON.stringify(await globalThis.nexus.diagnostico?.())]));
    }
    await local.close();
    await parar(pc, 'SIGKILL');
    pc = host(null);
    await pc.espera('! [host] Available');
  }

  console.log('Se cae el servidor');
  const [antes] = pidDe('nexus-signaling.exe');
  process.kill(antes, 'SIGKILL');
  comprobar(await hasta(async () => pidDe('nexus-signaling.exe').some((p) => p !== antes) && (await salud()), 30_000),
    'se levanta solo');

  console.log('Se reinicia el PC, sin nadie delante');
  await parar(pc, 'SIGKILL');
  // Ctrl+C es lo mas parecido que hay aqui a cerrar la ventana de Windows.
  await parar(servidor, 'SIGINT');
  const quedan = await hasta(() => pidDe('nexus-signaling.exe').length + pidDe('caddy.exe').length === 0, 5_000);
  comprobar(quedan, 'al cerrar la ventana no queda nada en marcha');
  servidor = iniciar();
  comprobar(await hasta(salud), 'el servidor vuelve');
  const otro = iniciar();
  await hasta(() => !vivos.has(otro.proceso));
  comprobar(otro.lineas.some((l) => l.includes('Ya hay un servidor en marcha')), 'abrirlo dos veces avisa en lugar de pisarse');
  pc = host(null);
  await pc.espera('{');
  const guardado = `https://${NOMBRE}/?v=2`;
  await hasta(async () => { try { return (await page.goto(guardado)).ok(); } catch { return false; } });
  const conectar = page.getByRole('button', { name: /conectar/i }).first();
  if (await conectar.isVisible().catch(() => false)) await conectar.click();
  await pc.espera('LLAMA ', 30_000);
  pc.ordenar('aceptar');
  comprobar(await hasta(async () => (await fotogramas()) > 0), 'y se vuelve a entrar sin testigo y sin emparejar de nuevo');
} catch (error) {
  comprobar(false, error.stack);
} finally {
  await navegador?.close();
  for (const p of vivos) p.kill('SIGTERM');
  await dormir(1_000);
  for (const programa of ['nexus-signaling.exe', 'caddy.exe']) for (const pid of pidDe(programa)) process.kill(pid, 'SIGKILL');
  rmSync(carpeta, { recursive: true, force: true });
}
console.log(fallos.length === 0 ? '\nTodo correcto.' : `\n${fallos.length} fallo(s).`);
process.exit(fallos.length === 0 ? 0 : 1);

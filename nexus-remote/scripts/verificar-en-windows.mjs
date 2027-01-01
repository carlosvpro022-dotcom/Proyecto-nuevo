// Comprueba el paquete que recibe la persona, en un Windows de verdad.
//
// Abre `iniciar.bat` como con un doble clic y sigue los pasos de `LEAME.txt`
// pulsando los botones de la aplicacion: escribir la direccion, pegar el testigo,
// atender, emparejar, comparar la huella y aceptar. Edge hace de telefono en el
// mismo equipo. Lo que se mira al final es lo que nunca se habia visto funcionar:
// la captura de la pantalla real y el raton y el teclado reales. Despues lo instala como
// servicios y comprueba que el mismo telefono sigue entrando, y que otro entra sin nadie.
//
// Uso (en Windows, con Edge y Playwright):
//   node scripts/verificar-en-windows.mjs <carpeta del paquete> <capturas>

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const { chromium } = createRequire(join(process.cwd(), 'x.js'))('playwright');
const [paquete, capturas] = process.argv.slice(2).map((r) => resolve(r));
mkdirSync(capturas, { recursive: true });

const fallos = [];
const comprobar = (bien, texto) => {
  // `::error::` lo ensena GitHub en la ejecucion, sin abrir el registro.
  console.log(bien ? `  ok   ${texto}` : `::error::${String(texto).replaceAll('\n', '%0A')}`);
  if (!bien) fallos.push(texto);
};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
async function hasta(condicion, tope = 20_000) {
  const limite = Date.now() + tope;
  while (Date.now() < limite) {
    if (await condicion()) return true;
    await dormir(200);
  }
  return false;
}
const powershell = (orden) =>
  execFileSync('powershell', ['-NoProfile', '-Command', orden], { encoding: 'utf8' }).trim();
const cursor = () => {
  const [x, y] = powershell(
    'Add-Type -AssemblyName System.Windows.Forms; $p=[Windows.Forms.Cursor]::Position; "$($p.X) $($p.Y)"',
  ).split(' ').map(Number);
  return { x, y };
};
/** Lo que ve una persona delante del equipo. */
const fotografiar = (nombre) => {
  try {
    powershell(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing;
      $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds;
      $i=New-Object Drawing.Bitmap $b.Width,$b.Height;
      [Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size);
      $i.Save('${join(capturas, nombre)}.png')`);
  } catch (error) {
    console.log(`  sin foto de la pantalla: ${error.message.split('\n')[0]}`);
  }
};

const INSTALADO = join(process.env.ProgramFiles, 'NexusRemote');
const TAILSCALE = join(process.env.ProgramFiles, 'Tailscale');
/** Los servicios: esta maquina ya es de un administrador, y Windows no pregunta. */
function instalador(que) {
  const hecho = spawnSync(join(paquete, 'nexus-instalador.exe'), [que], { encoding: 'utf8', timeout: 120_000 });
  console.log(`${hecho.stdout}${hecho.stderr}`.trim().replaceAll(/^/gm, '       | '));
  return hecho.status === 0;
}

let aplicacion;
let telefono;
let registro = '';
const bat = spawn('cmd', ['/c', '.\\iniciar.bat'], {
  cwd: paquete,
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9222' },
});
bat.stdout.on('data', (t) => (registro += t));
bat.stderr.on('data', (t) => (registro += t));

try {
  console.log('Arrancar');
  comprobar(await hasta(() => /Testigo de alta:\s+(\S+)/.test(registro), 40_000), 'iniciar.bat genera el testigo');
  const testigo = /Testigo de alta:\s+(\S+)/.exec(registro)?.[1] ?? '';
  comprobar(testigo.length === 72, `de 72 caracteres (${testigo.length})`);
  comprobar(await hasta(async () => {
    try { return (await fetch('http://127.0.0.1:8443/health')).ok; } catch { return false; }
  }), 'el servidor contesta');
  const abierta = await hasta(async () => {
    try { aplicacion = await chromium.connectOverCDP('http://127.0.0.1:9222'); return true; } catch { return false; }
  }, 60_000);
  comprobar(abierta, 'la aplicacion se abre');
  if (!abierta) throw new Error('sin ventana no hay nada mas que comprobar');
  await hasta(() => aplicacion.contexts()[0]?.pages().length > 0);
  const app = aplicacion.contexts()[0].pages()[0];
  app.setDefaultTimeout(20_000);
  const ir = (seccion) => app.locator('.nav__item', { hasText: seccion }).click();
  await app.locator('.nav__item').first().waitFor();
  fotografiar('1-aplicacion');

  console.log('Configurar, como dice LEAME.txt');
  await ir('Configuracion');
  comprobar(await app.getByText('esta cifrada en disco').isVisible(), 'la clave del equipo esta cifrada con DPAPI');
  await app.fill('#signaling-url', 'ws://127.0.0.1:8443/v1/signaling');
  await app.getByRole('button', { name: 'Guardar' }).first().click();
  await app.getByText('Servidor configurado').waitFor();
  await ir('Panel');
  await app.fill('#atender-token', testigo);
  await app.getByRole('button', { name: 'Empezar a atender' }).click();
  await app.getByText('Disponible', { exact: true }).waitFor();
  comprobar(true, 'atiende');

  console.log('Emparejar');
  await ir('Conexion remota');
  await app.getByRole('button', { name: 'Empezar', exact: true }).click();
  await app.getByRole('button', { name: 'Copiar el enlace' }).click();
  comprobar(await app.getByText('Enlace copiado').waitFor().then(() => true, () => false), 'el boton copia el enlace');
  const enlace = powershell('Get-Clipboard');
  comprobar(enlace.startsWith('http://127.0.0.1:8443/#'), 'que queda en el portapapeles de Windows');
  telefono = await chromium.launch({ channel: 'msedge', headless: false, args: ['--window-size=900,700', '--window-position=0,0'] });
  const page = await telefono.newPage({ viewport: null });
  await page.goto(enlace);
  // Hasta que la calcula, en su sitio hay unos puntos suspensivos.
  await page.waitForFunction(() => document.querySelector('#huella').textContent.includes('-'), null, { timeout: 20_000 });
  const huella = (await page.locator('#huella').innerText()).trim();
  await app.getByRole('button', { name: 'Coincide, autorizar' }).waitFor();
  const enElPc = (await app.getByLabel('Huella del dispositivo').innerText()).trim();
  comprobar(huella.length > 0 && huella === enElPc, `las dos huellas coinciden (${huella} y ${enElPc})`);
  await app.getByRole('button', { name: 'Coincide, autorizar' }).click();
  await app.getByRole('button', { name: 'Aceptar la sesion' }).click();

  console.log('La pantalla real');
  const fotogramas = () => page.evaluate(() => globalThis.nexus.fotogramas());
  const hayImagen = await hasta(async () => (await fotogramas()) > 0, 30_000);
  comprobar(hayImagen, 'el navegador recibe la pantalla de Windows');
  if (!hayImagen) {
    comprobar(false, `el telefono dice: ${await page.evaluate(() => globalThis.nexus.error ?? globalThis.nexus.pasos.at(-1))}`);
    await ir('Escritorio remoto');
    await app.screenshot({ path: join(capturas, 'escritorio-remoto.png'), fullPage: true });
    throw new Error('sin imagen no se puede probar lo demas');
  }
  const imagen = await page.evaluate(() => {
    const v = document.querySelector('video');
    const c = document.createElement('canvas');
    c.width = 64; c.height = 36;
    const x = c.getContext('2d');
    x.drawImage(v, 0, 0, 64, 36);
    const d = x.getImageData(0, 0, 64, 36).data;
    const tonos = new Set();
    for (let i = 0; i < d.length; i += 4) tonos.add((d[i] >> 4) * 256 + (d[i + 1] >> 4) * 16 + (d[i + 2] >> 4));
    return { ancho: v.videoWidth, alto: v.videoHeight, tonos: tonos.size };
  });
  comprobar(imagen.tonos > 3, `y no es una imagen vacia (${imagen.ancho}x${imagen.alto}, ${imagen.tonos} tonos)`);
  const ritmo = async () => {
    const [f0, t0] = [await fotogramas(), Date.now()];
    await dormir(4_000);
    return (((await fotogramas()) - f0) / ((Date.now() - t0) / 1000)).toFixed(1);
  };
  // Con el escritorio quieto, lo unico que cambia es el propio video: cada imagen
  // espera a que se vea la anterior, y sale lo que tarda en dar la vuelta. Para saber
  // cuantas puede enviar hace falta algo que cambie por su cuenta.
  console.log(`  ritmo con el escritorio quieto: ${await ritmo()} fotogramas por segundo`);
  const animada = spawn('powershell', ['-NoProfile', '-Command', `
    Add-Type -AssemblyName System.Windows.Forms
    $f=New-Object Windows.Forms.Form; $f.TopMost=$true; $f.StartPosition='Manual'; $f.SetBounds(0,0,320,160)
    $l=New-Object Windows.Forms.Label; $l.Dock='Fill'; $l.Font=New-Object Drawing.Font('Arial',40); $f.Controls.Add($l)
    $script:n=0; $t=New-Object Windows.Forms.Timer; $t.Interval=10
    $t.Add_Tick({ $script:n++; $l.Text="$($script:n)" }); $t.Start(); [void]$f.ShowDialog()`]);
  await dormir(3_000);
  console.log(`  ritmo con algo en movimiento: ${await ritmo()} fotogramas por segundo`);
  animada.kill();
  fotografiar('2-sesion');

  console.log('El raton y el teclado reales');
  const pantalla = powershell('Add-Type -AssemblyName System.Windows.Forms; $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; "$($b.Width) $($b.Height)"').split(' ').map(Number);
  // Donde esta la imagen: el video la centra y deja franjas negras a los lados.
  const caja = await page.locator('video').evaluate((v) => {
    const r = v.getBoundingClientRect();
    const escala = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const [width, height] = [v.videoWidth * escala, v.videoHeight * escala];
    return { x: r.x + (r.width - width) / 2, y: r.y + (r.height - height) / 2, width, height };
  });
  // Dos puntos en los que el cursor real cae fuera de la imagen: dentro de ella, la
  // pagina veria moverse el raton y lo volveria a mandar, porque es el mismo equipo.
  for (const [fx, fy] of [[0.95, 0.6], [0.03, 0.4]]) {
    await page.mouse.move(caja.x + caja.width * fx, caja.y + caja.height * fy);
    const cerca = await hasta(() => {
      const c = cursor();
      return Math.abs(c.x - pantalla[0] * fx) <= 4 && Math.abs(c.y - pantalla[1] * fy) <= 4;
    }, 6_000);
    comprobar(cerca, `el cursor de Windows va al ${fx * 100} % x ${fy * 100} % (${JSON.stringify(cursor())} de ${pantalla.join('x')})`);
  }
  // El teclado, contra una ventana propia que ensena lo que recibe. Va centrada en
  // el punto del clic, sea cual sea el tamano de la pantalla: si no, cae en otra.
  const salida = join(capturas, 'tecleado.txt');
  const ventana = spawn('powershell', ['-NoProfile', '-Command', `
    Add-Type -AssemblyName System.Windows.Forms
    $f=New-Object Windows.Forms.Form; $f.TopMost=$true; $f.StartPosition='Manual'
    $f.SetBounds(${Math.round(pantalla[0] * 0.7) - 200},${Math.round(pantalla[1] * 0.65) - 100},400,200)
    $t=New-Object Windows.Forms.TextBox; $t.Multiline=$true; $t.Dock='Fill'; $f.Controls.Add($t)
    $t.Add_TextChanged({ [IO.File]::WriteAllText('${salida}',$t.Text) })
    [IO.File]::WriteAllText('${salida}','lista'); [void]$f.ShowDialog()`]);
  await hasta(() => existsSync(salida));
  await dormir(2_000);
  await page.mouse.click(caja.x + caja.width * 0.7, caja.y + caja.height * 0.65);
  await dormir(1_000);
  // Se manda desde la pagina, y no con el teclado simulado del navegador, porque
  // el clic real ya le ha quitado el foco: es lo que pasa al controlarse uno mismo.
  await page.keyboard.insertText('ñandú €');
  const texto = () => readFileSync(salida, 'utf8');
  await hasta(() => texto() === 'ñandú €', 8_000);
  comprobar(texto() === 'ñandú €', `un clic y un texto llegan a otra ventana ("${texto()}")`);
  fotografiar('3-teclado');
  ventana.kill();

  console.log('Volver a abrir');
  await page.click('#desconectar');
  await ir('Panel');
  await app.getByText('Empezar a atender al abrir la aplicacion').click();
  await dormir(1_000);
  await aplicacion.close().catch(() => {});
  powershell('Stop-Process -Name nexus-host -Force');
  await dormir(2_000);
  spawn(join(paquete, 'nexus-host.exe'), { cwd: paquete, detached: true, stdio: 'ignore',
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9222' } }).unref();
  await hasta(async () => {
    try { aplicacion = await chromium.connectOverCDP('http://127.0.0.1:9222'); return aplicacion.contexts()[0].pages().length > 0; } catch { return false; }
  }, 40_000);
  const otra = aplicacion.contexts()[0].pages()[0];
  comprobar(await otra.getByText('Disponible', { exact: true }).waitFor({ timeout: 20_000 }).then(() => true, () => false),
    'al reabrirla atiende sola, sin escribir nada');

  console.log('Pasar a los servicios');
  await aplicacion.close().catch(() => {});
  powershell('Stop-Process -Name nexus-host,nexus-signaling -Force');
  bat.kill();
  // Tailscale, de mentira: contesta que este PC tiene nombre y ya comparte la entrada.
  powershell(`New-Item -ItemType Directory -Force '${TAILSCALE}' | Out-Null
    Add-Type -OutputType ConsoleApplication -OutputAssembly '${TAILSCALE}\\tailscale.exe' -TypeDefinition '
      public static class P { public static void Main(string[] a) {
        System.Console.WriteLine(a[0] == "status"
          ? "{\\"Self\\":{\\"DNSName\\":\\"mi-pc.tail0000.ts.net.\\"}}"
          : "{\\"Proxy\\":\\"http://127.0.0.1:8443\\"}"); } }'`);
  comprobar(instalador('instalar'), 'se instala');
  comprobar(powershell("(Get-Service NexusRemote* | Where-Object Status -eq 'Running').Count") === '3', 'los tres servicios estan en marcha');
  const ventanaDelServicio = async () => {
    spawn(join(INSTALADO, 'nexus-host.exe'), { detached: true, stdio: 'ignore' }).unref();
    await hasta(async () => {
      try { aplicacion = await chromium.connectOverCDP('http://127.0.0.1:9222'); return aplicacion.contexts()[0].pages().length > 0; } catch { return false; }
    }, 40_000);
    const suya = aplicacion.contexts()[0].pages()[0];
    suya.setDefaultTimeout(20_000);
    await suya.locator('.nav__item').first().waitFor();
    return suya;
  };
  const cerrarVentana = async () => {
    await aplicacion.close().catch(() => {});
    powershell('Stop-Process -Name nexus-host -Force');
  };
  const seVe = async (pagina) => {
    const cuantos = () => pagina.evaluate(() => globalThis.nexus?.fotogramas?.() ?? 0);
    if (!(await hasta(async () => (await cuantos()) > 0, 30_000))) {
      console.log(`  el telefono dice: ${await pagina.evaluate(() => globalThis.nexus?.error ?? globalThis.nexus?.pasos?.at(-1))}`);
      return false;
    }
    const antes = await cuantos();
    return hasta(async () => (await cuantos()) > antes + 5, 15_000);
  };
  const suya = await ventanaDelServicio();
  await suya.getByText('Disponible', { exact: true }).waitFor();
  await page.goto('http://127.0.0.1:8443/');
  await page.click('#conectar');
  await suya.getByRole('button', { name: 'Aceptar la sesion' }).click();
  comprobar(await seVe(page), 'el telefono de antes entra sin volver a emparejarse, y ve la pantalla');
  fotografiar('4-servicios');
  const marco = await page.locator('video').evaluate((v) => {
    const r = v.getBoundingClientRect();
    const escala = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    return { x: r.x + (r.width - v.videoWidth * escala) / 2, y: r.y + (r.height - v.videoHeight * escala) / 2,
      width: v.videoWidth * escala, height: v.videoHeight * escala };
  });
  await page.mouse.move(marco.x + marco.width * 0.95, marco.y + marco.height * 0.6);
  comprobar(await hasta(() => Math.abs(cursor().x - pantalla[0] * 0.95) <= 4, 6_000), 'y mueve el raton, desde un servicio sin privilegios');
  await page.click('#desconectar');

  console.log('Otro dispositivo, sin nadie delante');
  const navega = (seccion) => suya.locator('.nav__item', { hasText: seccion }).click();
  await navega('Conexion remota');
  await suya.getByText('Permitir acceso desatendido').click();
  await suya.getByRole('button', { name: 'Empezar', exact: true }).click();
  await suya.getByRole('button', { name: 'Copiar el enlace' }).click();
  await suya.getByText('Enlace copiado').waitFor();
  // El enlace es para fuera; aqui no hay Tailscale de verdad que lleve hasta este PC.
  const paraFuera = powershell('Get-Clipboard');
  const otro = await telefono.newContext({ viewport: null });
  const tableta = await otro.newPage();
  await tableta.goto(paraFuera.replace(/^https?:\/\/[^/#]+/, 'http://127.0.0.1:8443').replaceAll(/wss(:|%3A)(\/\/|%2F%2F)mi-pc\.tail0000\.ts\.net/g, 'ws://127.0.0.1:8443'));
  await suya.getByRole('button', { name: 'Coincide, autorizar' }).click();
  comprobar(await seVe(tableta), 'se empareja y entra');
  await cerrarVentana();
  comprobar(await seVe(tableta), 'cerrar la ventana no le corta');
  powershell('Restart-Service NexusRemoteNucleo,NexusRemoteEntrada,NexusRemoteSupervisor -Force');
  await tableta.goto('about:blank');
  await tableta.goto('http://127.0.0.1:8443/');
  // El PC tarda un momento en volver: se insiste, como haria una persona.
  await hasta(async () => {
    if (await tableta.locator('#conectar').isEnabled()) await tableta.click('#conectar');
    return hasta(() => tableta.evaluate(() => (globalThis.nexus?.fotogramas?.() ?? 0) > 0), 4_000);
  }, 40_000);
  comprobar(await seVe(tableta), 'y tras reiniciar los servicios vuelve a entrar sin nadie en el PC');
  fotografiar('5-sin-nadie');
  await otro.close();

  console.log('Volver atras');
  comprobar(instalador('quitar'), 'se quita');
  comprobar(powershell('@(Get-Service NexusRemote*).Count') === '0', 'sin servicios');
} catch (error) {
  comprobar(false, error.stack);
  fotografiar('fallo');
  try {
    await aplicacion?.contexts()[0]?.pages()[0]?.screenshot({ path: join(capturas, 'fallo-aplicacion.png') });
  } catch { /* la ventana ya no esta */ }
} finally {
  writeFileSync(join(capturas, 'iniciar.txt'), registro.replace(/(Testigo de alta:\s+)\S+/, '$1(oculto)'));
  await telefono?.close().catch(() => {});
  try {
    for (const nombre of ['nucleo', 'entrada', 'supervisor']) {
      const log = join(process.env.ProgramData, 'NexusRemote', nombre, `${nombre}.log`);
      console.log(`--- ${nombre}\n${readFileSync(log, 'utf8').split('\n').slice(-40).join('\n')}`);
    }
  } catch { /* ya no estan */ }
  if (existsSync(INSTALADO)) {
    try { powershell('Stop-Process -Name nexus-host -Force -ErrorAction SilentlyContinue'); } catch { /* ya no esta */ }
    instalador('quitar');
  }
  rmSync(TAILSCALE, { recursive: true, force: true });
  for (const p of ['nexus-host', 'nexus-signaling']) {
    try { powershell(`Stop-Process -Name ${p} -Force -ErrorAction SilentlyContinue`); } catch { /* ya no esta */ }
  }
  bat.kill();
}
console.log(fallos.length === 0 ? '\nTodo correcto.' : `\n${fallos.length} fallo(s).`);
process.exit(fallos.length === 0 ? 0 : 1);

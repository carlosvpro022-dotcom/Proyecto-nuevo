// Los guiones del servidor cuando se entra por una red privada de Tailscale.
//
// `tailscale` es aqui un programa de mentira que contesta lo mismo que el de verdad y
// apunta lo que le piden: lo que se prueba son los guiones, no Tailscale. Que un
// telefono entre de verdad por esa red solo se puede comprobar con el telefono.
//
//   node scripts/verificar-red-privada.mjs <pwsh>

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const RAIZ = resolve(import.meta.dirname, '..');
const pwsh = process.argv[2] && resolve(process.argv[2]);
if (!pwsh) throw new Error('uso: verificar-red-privada.mjs <pwsh>');
const NOMBRE = 'mi-pc.tail0000.ts.net';
const COMPARTE = { TCP: { 443: { HTTPS: true } }, Web: { [`${NOMBRE}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8443' } } } } };

let fallos = 0;
const comprobar = (bien, texto) => {
  console.log(bien ? `  ok   ${texto}` : `::error::${texto}`);
  if (!bien) fallos += 1;
};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const salud = async () => { try { return (await fetch('http://127.0.0.1:8443/health')).ok; } catch { return false; } };
async function hasta(condicion, tope = 20_000) {
  for (const limite = Date.now() + tope; Date.now() < limite; await dormir(200)) if (await condicion()) return true;
  return false;
}

const carpeta = mkdtempSync(join(tmpdir(), 'nexus privada '));
const estado = join(carpeta, 'estado.json');
const pedido = join(carpeta, 'pedido.txt');
const ps = (guion, ...args) => ['-NoProfile', '-File', join(carpeta, `${guion}-servidor.ps1`), ...args];
const env = { ...process.env, PATH: `${join(carpeta, 'bin')}:${process.env.PATH}` };
let servidor;
try {
  execFileSync('cargo', ['build', '-q', '-p', 'nexus-signaling'], { cwd: RAIZ, stdio: 'inherit' });
  for (const g of ['configurar', 'iniciar', 'comprobar']) {
    copyFileSync(join(RAIZ, `infrastructure/windows/${g}-servidor.ps1`), join(carpeta, `${g}-servidor.ps1`));
  }
  copyFileSync(join(RAIZ, 'target/debug/nexus-signaling'), join(carpeta, 'nexus-signaling.exe'));
  mkdirSync(join(carpeta, 'web'));
  writeFileSync(join(carpeta, 'web/index.html'), '<!doctype html>');
  mkdirSync(join(carpeta, 'bin'));
  const falso = join(carpeta, 'bin/tailscale');
  writeFileSync(falso, `#!/bin/sh\necho "$*" >> "${pedido}"\n[ "$2" = status ] && cat "${estado}"\nexit 0\n`);
  chmodSync(falso, 0o755);

  const arrancar = () => {
    servidor = spawn(pwsh, ps('iniciar', '-SinAplicacion'), { cwd: carpeta, env });
    servidor.texto = '';
    for (const s of [servidor.stdout, servidor.stderr]) s.on('data', (t) => (servidor.texto += t));
    return servidor;
  };
  const parar = async () => {
    servidor.kill('SIGINT');
    return hasta(async () => servidor.exitCode !== null && !(await salud()), 8_000);
  };

  console.log('Configurar');
  writeFileSync(estado, '{}');
  // En Linux no hay carpeta de inicio y el guion se queda en esa pregunta, ya pasado lo
  // que se mira aqui. El texto final se ve en la segunda vuelta, sin preguntas.
  const configurar = (...mas) => spawnSync(pwsh, ps('configurar', '-Nombre', NOMBRE, '-Puerto', '51820', ...mas),
    { cwd: carpeta, env, input: 'n\n', encoding: 'utf8', timeout: 30_000 }).stdout;
  const preguntas = configurar();
  comprobar(existsSync(pedido) && readFileSync(pedido, 'utf8').trim() === 'serve --bg 8443', 'pide compartir el servidor solo en la red privada');
  comprobar(/se suspenda/.test(preguntas) && !/cortafuegos/.test(preguntas), 'no toca el cortafuegos');
  const final = configurar('-SoloArchivos');
  comprobar(/no hay que tocar nada/.test(final) && !/TCP 80/.test(final), 'ni manda abrir puertos');
  comprobar(!existsSync(join(carpeta, 'datos/Caddyfile')), 'ni prepara Caddy');

  console.log('Compartido');
  writeFileSync(estado, JSON.stringify(COMPARTE));
  arrancar();
  comprobar(await hasta(salud), 'el servidor arranca sin caddy.exe');
  comprobar(!/caddy|vuelva a ejecutar/i.test(servidor.texto), 'y sin quejarse');
  const informe = () => spawnSync(pwsh, ps('comprobar'), { cwd: carpeta, env, encoding: 'utf8', timeout: 90_000 }).stdout;
  comprobar(/BIEN\s+comparte/.test(informe()), 'comprobar-servidor lo da por bueno');
  writeFileSync(estado, JSON.stringify({ ...COMPARTE, AllowFunnel: { [`${NOMBRE}:443`]: true } }, null, 2));
  comprobar(/MAL\s+"Funnel"/.test(informe()), 'y avisa si se publica en Internet');
  comprobar(await parar(), 'al cerrarlo no queda nada en marcha');

  console.log('Publicado en Internet por error');
  arrancar();
  comprobar(await hasta(() => servidor.exitCode !== null, 15_000) && servidor.exitCode === 1, 'se niega a arrancar');
  comprobar(/todo Internet/.test(servidor.texto) && !(await salud()), 'lo explica y no deja el servidor puesto');

  console.log('Sin compartir');
  writeFileSync(estado, '{}');
  arrancar();
  comprobar(await hasta(salud) && await hasta(() => /vuelva a ejecutar configurar-servidor/.test(servidor.texto)), 'arranca, pero dice lo que falta');
  await parar();
} catch (error) {
  comprobar(false, error.stack);
} finally {
  if (servidor?.exitCode === null) { servidor.kill('SIGINT'); await dormir(1_500); servidor.kill('SIGKILL'); }
  rmSync(carpeta, { recursive: true, force: true });
}
console.log(fallos === 0 ? '\nTodo correcto.' : `\n${fallos} fallo(s).`);
process.exit(fallos === 0 ? 0 : 1);

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadSettings, restore } from './copias.js';

// Uso, con la base de datos de destino vacía:
//   npm run restaurar -- /ruta/copia-AAAAMMDDTHHMMSSZ   desde una carpeta
//   npm run restaurar -- copia-AAAAMMDDTHHMMSSZ         desde el almacén externo; sin nombre, los enseña
const from = process.argv[2];
let temporary: string | undefined;
try {
  const s = loadSettings({ COPIAS_DIR: '.', ...process.env });
  if (!from) {
    console.log(s.external ? `Copias en el almacén externo:\n${(await s.external.copies()).join('\n') || 'ninguna'}` : 'Uso: npm run restaurar -- /ruta/de/la/copia');
    process.exitCode = 1;
  } else {
    let folder = from;
    if (s.external && !/[\\/]/.test(from)) {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'nexus-restaurar-'));
      folder = await s.external.download(from, temporary);
    }
    const r = await restore(s, folder, process.env['APP_DB_PASSWORD']);
    console.log(`Restaurado lo que había el ${r.at}, con ${r.files} archivos.
La parada de emergencia queda puesta y se han cancelado ${r.cancelled} propuestas.
Antes de levantarla, mira en WhatsApp, Facebook y el administrador de anuncios qué salió después de esa hora.`);
  }
} catch (e) {
  console.error(`No se pudo restaurar. ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  if (temporary) await rm(temporary, { recursive: true, force: true });
}

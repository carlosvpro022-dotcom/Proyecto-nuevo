import { loadSettings, restore } from './copias.js';

// Uso: npm run restaurar -- /ruta/copia-AAAAMMDDTHHMMSSZ, con la base de datos de destino vacía.
const folder = process.argv[2];
if (!folder) {
  console.error('Uso: npm run restaurar -- /ruta/de/la/copia');
  process.exit(1);
}
try {
  const r = await restore(loadSettings({ COPIAS_DIR: '.', ...process.env }), folder, process.env['APP_DB_PASSWORD']);
  console.log(`Restaurado lo que había el ${r.at}, con ${r.files} archivos.
La parada de emergencia queda puesta y se han cancelado ${r.cancelled} propuestas.
Antes de levantarla, mira en WhatsApp, Facebook y el administrador de anuncios qué salió después de esa hora.`);
} catch (e) {
  console.error(`No se pudo restaurar. ${(e as Error).message}`);
  process.exitCode = 1;
}

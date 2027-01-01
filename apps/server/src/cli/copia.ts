import { backup, loadSettings } from './copias.js';

// Uso: npm run copia. Pensado para ejecutarse solo, una vez al día.
try {
  const r = await backup(loadSettings());
  console.log(`Copia hecha en ${r.folder}: ${r.tables} tablas y ${r.files} archivos`);
} catch (e) {
  console.error(`No se pudo hacer la copia. ${(e as Error).message}`);
  process.exitCode = 1;
}

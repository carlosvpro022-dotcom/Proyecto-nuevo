import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { backup, loadSettings } from './copias.js';

// Uso: npm run copia. Hace una copia y termina.
// Con --diaria se queda en marcha y hace una cada día, también si el equipo estuvo apagado a esa hora.
const HOUR = 3_600_000;

async function once(): Promise<boolean> {
  try {
    const s = loadSettings();
    const r = await backup(s);
    console.log(`Copia hecha en ${r.folder}${s.external ? ' y en el almacén externo' : ''}: ${r.tables} tablas y ${r.files} archivos`);
    if (r.warning) console.error(`No se pudieron borrar las copias antiguas de fuera. ${r.warning}`);
    return true;
  } catch (e) {
    console.error(`No se pudo hacer la copia. ${(e as Error).message}`);
    return false;
  }
}
async function due(): Promise<boolean> {
  const client = new pg.Client({ connectionString: process.env['MIGRATION_DATABASE_URL'] });
  client.on('error', () => {});
  try {
    await client.connect();
    return !(await client.query(`select 1 from nexus.system_marks where name = 'copia' and at > now() - interval '24 hours'`)).rowCount;
  } catch (e) {
    console.error(`No se sabe cuándo fue la última copia. ${(e as Error).message}`);
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv.includes('--diaria')) {
  process.once('SIGTERM', () => process.exit(0));
  for (;;) {
    // Si falla, se vuelve a intentar en una hora. El panel avisa a las 26.
    const failed = (await due()) && !(await once());
    await wait(failed ? HOUR : HOUR / 4);
  }
} else if (!(await once())) process.exitCode = 1;

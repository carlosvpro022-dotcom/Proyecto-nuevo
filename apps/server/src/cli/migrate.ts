import { migrate } from './migrations.js';

const url = process.env['MIGRATION_DATABASE_URL'];
if (!url) throw new Error('Falta MIGRATION_DATABASE_URL');
const applied = await migrate(url, process.env['APP_DB_PASSWORD']);
console.log(applied.length ? `Migraciones aplicadas: ${applied.join(', ')}` : 'La base de datos ya estaba al día');

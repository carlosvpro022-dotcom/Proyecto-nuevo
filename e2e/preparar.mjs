// Base de datos limpia para las pruebas de navegador.
import pg from 'pg';
import { migrate } from '../apps/server/dist/cli/migrations.js';

const admin = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL });
await admin.connect();
await admin.query('drop database if exists nexus_e2e with (force)');
await admin.query('create database nexus_e2e');
await admin.end();
await migrate(process.env.MIGRATION_DATABASE_URL, process.env.APP_DB_PASSWORD);

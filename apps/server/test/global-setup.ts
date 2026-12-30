import './env.js';
import pg from 'pg';
import { migrate } from '../src/cli/migrations.js';

export default async function setup() {
  const admin = new pg.Client({ connectionString: process.env['ADMIN_DATABASE_URL'] });
  await admin.connect();
  await admin.query('drop database if exists nexus_test with (force)');
  await admin.query('create database nexus_test');
  await admin.end();
  const url = process.env['MIGRATION_DATABASE_URL']!;
  const first = await migrate(url, process.env['APP_DB_PASSWORD']);
  const second = await migrate(url);
  if (!first.length || second.length) throw new Error('Las migraciones no son repetibles');
}

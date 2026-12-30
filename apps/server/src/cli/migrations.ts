import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../db/migrations');

/**
 * Aplica las migraciones que falten, cada una en su transacción. Una ya
 * aplicada no puede editarse: se detecta por su huella.
 */
export async function migrate(databaseUrl: string, appPassword?: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('select pg_advisory_lock(7262026)');
    await client.query(`create schema if not exists nexus_migrations`);
    await client.query(`create table if not exists nexus_migrations.applied
      (name text primary key, checksum text not null, applied_at timestamptz not null default now())`);
    const { rows } = await client.query<{ name: string; checksum: string }>('select name, checksum from nexus_migrations.applied');
    const known = new Map(rows.map((r) => [r.name, r.checksum]));

    const applied: string[] = [];
    for (const name of (await fs.readdir(DIR)).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = await fs.readFile(path.join(DIR, name), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const previous = known.get(name);
      if (previous === checksum) continue;
      if (previous) throw new Error(`La migración ${name} cambió después de aplicarse. Crea una nueva.`);
      try {
        await client.query('begin');
        await client.query(sql);
        await client.query('insert into nexus_migrations.applied (name, checksum) values ($1, $2)', [name, checksum]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw error;
      }
      applied.push(name);
    }
    if (appPassword) {
      await client.query(`alter role nexus_app login password ${client.escapeLiteral(appPassword)}`);
    }
    return applied;
  } finally {
    await client.end();
  }
}

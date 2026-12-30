// Criterio 2.4: el candado lo impone la base de datos, aunque la aplicación falle.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appPool, createPerson, type Person } from './support.js';

const db = appPool();
let person: Person;
beforeAll(async () => {
  person = await createPerson(db, 'propietario');
});
afterAll(() => db.end());

async function propose(expires = '1 hour'): Promise<string> {
  const { rows } = await db.query(
    `insert into action_proposals (kind, origin, summary, payload, state, expires_at)
     values ('simulado.mensaje', 'ai', 's', '{"text":"a"}', 'pending', now() + $1::interval) returning id`,
    [expires],
  );
  return rows[0].id;
}
async function sign(id: string, hash?: string): Promise<string> {
  const { rows } = await db.query(
    `insert into approvals (proposal_id, approved_hash, approved_by)
     select id, coalesce($2, payload_hash), $3 from action_proposals where id = $1 returning id`,
    [id, hash ?? null, person.id],
  );
  return rows[0].id;
}
const setState = (id: string, state: string) => db.query('update action_proposals set state = $2 where id = $1', [id, state]);
const execute = (approval: string | null) => db.query('insert into outbound_executions (approval_id) values ($1)', [approval]);

describe('candado de aprobación', () => {
  it('acepta una aprobación válida, y solo una vez', async () => {
    const id = await propose();
    const approval = await sign(id);
    await setState(id, 'approved');
    await execute(approval);
    await expect(execute(approval)).rejects.toThrow(/unique/);
  });

  it('con 50 ejecuciones simultáneas solo prospera una', async () => {
    const id = await propose();
    const approval = await sign(id);
    await setState(id, 'approved');
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => execute(approval)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('rechaza ejecutar sin aprobación', async () => {
    await expect(execute(null)).rejects.toThrow('sin aprobación válida');
  });

  it('rechaza ejecutar si sigue pendiente', async () => {
    await expect(execute(await sign(await propose()))).rejects.toThrow('sin aprobación válida');
  });

  it('rechaza ejecutar si caducó después de aprobarse', async () => {
    const id = await propose('300 milliseconds');
    const approval = await sign(id);
    await setState(id, 'approved');
    await new Promise((r) => setTimeout(r, 400));
    await expect(execute(approval)).rejects.toThrow('sin aprobación válida');
  });

  it('rechaza aprobar un contenido distinto del propuesto', async () => {
    const id = await propose();
    await sign(id, '0'.repeat(64));
    await expect(setState(id, 'approved')).rejects.toThrow('no hay aprobación válida');
  });

  it('impide cambiar cualquier dato de una propuesta pendiente', async () => {
    const id = await propose();
    for (const change of [`payload = '{"text":"b"}'`, `summary = 'otro'`, `kind = 'simulado.anuncio'`, `max_spend_minor = 5, currency = 'EUR'`, `expires_at = now() + interval '9 days'`]) {
      await expect(db.query(`update action_proposals set ${change} where id = $1`, [id])).rejects.toThrow('inmutable');
    }
  });

  it('no deja saltarse estados', async () => {
    const id = await propose();
    await expect(setState(id, 'approved')).rejects.toThrow('no hay aprobación válida');
    await expect(setState(id, 'executed')).rejects.toThrow('transición no permitida');
    await sign(id);
    await setState(id, 'approved');
    await expect(setState(id, 'executing')).rejects.toThrow('no hay ejecución autorizada');
    await expect(
      db.query(`insert into action_proposals (kind, origin, summary, payload, state, expires_at)
                values ('x', 'ai', 's', '{}', 'approved', now() + interval '1 hour')`),
    ).rejects.toThrow('nace como borrador');
  });

  it('rechaza ejecutar con la parada de emergencia activa', async () => {
    const id = await propose();
    const approval = await sign(id);
    await setState(id, 'approved');
    await db.query('update system_flags set emergency_stop = true');
    try {
      await expect(execute(approval)).rejects.toThrow('parada de emergencia');
    } finally {
      await db.query('update system_flags set emergency_stop = false');
    }
  });

  it('el usuario de la aplicación no puede borrar ni reescribir el rastro', async () => {
    for (const sql of [
      'delete from audit_log',
      `update audit_log set action = 'x'`,
      'delete from approvals',
      'update approvals set approved_at = now()',
      'delete from outbound_executions',
      'update outbound_executions set approval_id = null',
      'delete from action_proposals',
      'delete from users',
      'alter table action_proposals disable trigger all',
      'drop trigger guard_execution on outbound_executions',
      'create table nexus.x (a int)',
    ]) {
      await expect(db.query(sql), sql).rejects.toThrow(/permission denied|must be owner/);
    }
  });
});

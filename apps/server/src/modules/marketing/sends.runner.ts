import { Inject, Injectable } from '@nestjs/common';
import { Db, type Queryable } from '../../common/db.js';
import { addressOf } from '../conversations/outgoing.js';
import { QUEUES } from '../jobs/queues.js';

const BATCH = 50;
const NEXT_SECONDS = process.env['NODE_ENV'] === 'test' ? 0 : 5;
const CLOSED_SECONDS = 600;
/** Con esta cantidad seguida de fallos, algo va mal para todos: se para y que lo mire una persona. */
const FAILURES_IN_A_ROW = 10;

/**
 * Reparte un envío aprobado. Cada mensaje es una propuesta hija con la
 * aprobación de su lista, y sale por el mismo camino que los demás. Parar en
 * cualquier punto y volver a empezar no repite a nadie.
 */
@Injectable()
export class SendsRunner {
  constructor(@Inject(Db) private readonly db: Db) {}

  async run(id: string): Promise<void> {
    const { rows } = await this.db.query<{ officeHours: boolean; open: boolean; stopped: boolean; failing: boolean }>(
      `select s.office_hours "officeHours", in_office_hours(now()) open, f.emergency_stop stopped,
              (select count(*) = ${FAILURES_IN_A_ROW} and bool_and(state = 'failed') from (
                 select state from message_campaign_recipients where campaign_id = s.id and state in ('sent', 'failed') order by updated_at desc limit ${FAILURES_IN_A_ROW}) x) failing
         from message_campaigns s, system_flags f where s.id = $1 and s.state = 'sending'`,
      [id],
    );
    const send = rows[0];
    if (!send) return;
    if (send.stopped) return this.pause(id, 'Se activó la parada de emergencia');
    if (send.failing) return this.pause(id, `Han fallado ${FAILURES_IN_A_ROW} mensajes seguidos. Mira el motivo antes de reanudar`);
    if (send.officeHours && !send.open) return this.again(id, CLOSED_SECONDS);

    const { rows: next } = await this.db.query<{ contact_id: string }>(
      `select contact_id from message_campaign_recipients r where campaign_id = $1 and state = 'pending'
          and (select count(*) from message_campaign_recipients where campaign_id = $1 and state = 'queued') < ${BATCH} order by contact_id limit ${BATCH}`,
      [id],
    );
    for (const r of next) await this.db.tx((q) => this.queue(q, id, r.contact_id));

    const { rows: left } = await this.db.query<{ n: number }>(`select count(*) n from message_campaign_recipients where campaign_id = $1 and state in ('pending', 'queued')`, [id]);
    if (left[0]!.n) return this.again(id, NEXT_SECONDS);
    await this.db.query(`update message_campaigns set state = 'done' where id = $1 and state = 'sending'`, [id]);
  }

  private async queue(q: Queryable, id: string, recipient: string): Promise<void> {
    // La parada y la pausa esperan a que esto termine, y al revés.
    if ((await q.query<{ stopped: boolean }>('select emergency_stop stopped from system_flags for share')).rows[0]?.stopped !== false) return;
    const { rows } = await q.query<{ parent: string; message: object; approver: string; contact: string; why: string | null }>(
      `select m.id parent, mass_message(m.payload -> 'message', r.contact_id) message, a.approved_by approver, k.id contact,
              case when k.erased_at is not null then 'Datos borrados a petición' when k.is_blocked then 'El contacto está bloqueado'
                   when (latest_consent(k.id, 'whatsapp')).granted is not true then 'Ya no consta su permiso' end why
         from message_campaigns s join message_campaign_recipients r on r.campaign_id = s.id join contacts k0 on k0.id = r.contact_id
         join contacts k on k.id = coalesce(k0.merged_into, k0.id) join action_proposals m on m.id = s.proposal_id join approvals a on a.proposal_id = m.id
        where s.id = $1 and s.state = 'sending' and r.contact_id = $2 and r.state = 'pending' for update of r for share of s`,
      [id, recipient],
    );
    const r = rows[0];
    if (!r) return;
    const to = r.why ? null : await addressOf(q, r.contact, 'whatsapp');
    // Dos fichas de la lista pudieron unirse después: es la misma persona.
    const twin = (await q.query(
      `select 1 from message_campaign_recipients x join contacts k on k.id = x.contact_id where x.campaign_id = $1 and x.contact_id <> $2
          and x.state in ('queued', 'sent', 'unknown') and coalesce(k.merged_into, k.id) = $3`,
      [id, recipient, r.contact],
    )).rowCount;
    const why = r.why ?? (twin ? 'Es la misma persona que otra de la lista' : to ? null : 'Ya no tiene WhatsApp');
    if (why) {
      await q.query(`update message_campaign_recipients set state = 'skipped', reason = $3 where campaign_id = $1 and contact_id = $2`, [id, recipient, why]);
      return;
    }
    const conversation = (await q.query<{ id: string }>(
      `insert into conversations (contact_id, channel) values ($1, 'whatsapp') on conflict (contact_id, channel) do update set channel = excluded.channel returning id`,
      [r.contact],
    )).rows[0]!.id;
    const { rows: made } = await q.query<{ id: string; hash: string }>(
      `insert into action_proposals (kind, origin, summary, payload, state, created_by, parent_id, expires_at)
       select 'whatsapp.mensaje', 'human', 'Mensaje de un envío a varios', $1, 'pending', created_by, id, now() + interval '10 minutes' from action_proposals where id = $2
       returning id, payload_hash hash`,
      [{ conversationId: conversation, to, message: r.message }, r.parent],
    );
    const p = made[0]!;
    await q.query(`update message_campaign_recipients set state = 'queued', proposal_id = $3, reason = null where campaign_id = $1 and contact_id = $2`, [id, recipient, p.id]);
    await q.query('insert into approvals (proposal_id, approved_hash, approved_by) values ($1, $2, $3)', [p.id, p.hash, r.approver]);
    await q.query(`update action_proposals set state = 'approved' where id = $1`, [p.id]);
    await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.executions, p.id]);
  }

  private async pause(id: string, why: string): Promise<void> {
    await this.db.query(`update message_campaigns set state = 'paused', paused_reason = $2 where id = $1 and state = 'sending'`, [id, why]);
  }

  private async again(id: string, seconds: number): Promise<void> {
    await this.db.query('insert into jobs_outbox (queue, ref_id, run_at) values ($1, $2, now() + make_interval(secs => $3))', [QUEUES.sends, id, seconds]);
  }
}

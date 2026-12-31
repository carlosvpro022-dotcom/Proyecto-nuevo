import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { createTaskInput, Task, taskQuery, updateTaskInput, User } from '@nexus/contracts';
import type { z } from 'zod';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService } from '../audit/audit.service.js';
import { viewerParams } from '../conversations/access.js';
import { ContactsService } from '../conversations/contacts.service.js';
import type { PersonActor } from '../conversations/conversations.service.js';
import { OpportunitiesService } from './opportunities.service.js';
import { assertActive, CURRENT_NAME } from './shared.js';

/** Un asesor ve las que tiene y las que encargó. Usa $1 y $2. */
const OWN = '($1::boolean or t.assigned_to = $2::uuid or t.created_by = $2::uuid)';
const SELECT = `
  select t.id, t.title, t.due_at "dueAt", t.done_at is null and t.due_at <= now() overdue, t.done_at "doneAt",
         jsonb_build_object('id', u.id, 'name', u.name) "assignedTo",
         case when k.id is null then null else jsonb_build_object('id', k.id, 'name', ${CURRENT_NAME}) end contact,
         case when o.id is null then null else jsonb_build_object('id', o.id, 'title', o.title) end opportunity
    from tasks t
    join users u on u.id = t.assigned_to
    left join contacts k0 on k0.id = t.contact_id
    left join contacts k on k.id = coalesce(k0.merged_into, k0.id)
    left join opportunities o on o.id = t.opportunity_id
   where ${OWN}`;

@Injectable()
export class TasksService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(OpportunitiesService) private readonly opportunities: OpportunitiesService,
  ) {}

  /** «Vencida» se calcula al preguntar: el aviso no depende de ningún proceso que pueda pararse. */
  async list(viewer: User, f: z.infer<typeof taskQuery>): Promise<Task[]> {
    const { rows } = await this.db.query<Task>(
      `${SELECT} and ($3 = 'done') = (t.done_at is not null)
          and ($4::uuid is null or t.opportunity_id = $4)
          and ($5 or $4 is not null or t.assigned_to = $2 or ($3 = 'alerts' and $6 and u.status <> 'active'))
          and ($3 <> 'alerts' or t.due_at <= now())
        order by case when $3 = 'done' then t.done_at end desc, t.due_at limit 300`,
      // Lo vencido de alguien que ya no está le llega al propietario: nadie más lo vería.
      [...viewerParams(viewer), f.show, f.opportunityId ?? null, f.everyone && f.show !== 'alerts', viewer.role === 'propietario'],
    );
    return rows;
  }

  async create(actor: PersonActor, v: z.infer<typeof createTaskInput>): Promise<Task> {
    return this.db.tx(async (q) => {
      const opportunity = v.opportunityId ? await this.opportunities.lock(q, actor.user, v.opportunityId) : null;
      const contact = opportunity?.contact_id ?? (v.contactId ? (await this.contacts.find(q, actor.user, v.contactId)).id : null);
      if (v.assignedTo) await assertActive(q, v.assignedTo);
      const { rows } = await q.query<{ id: string }>(
        `insert into tasks (title, contact_id, opportunity_id, assigned_to, due_at, created_by) values ($1, $2, $3, $4, $5, $6) returning id`,
        [v.title, contact, v.opportunityId ?? null, v.assignedTo ?? actor.id, v.dueAt, actor.id],
      );
      const id = rows[0]!.id;
      await this.audit.record(q, actor, 'tarea.creada', { entity: 'task', id }, { assignedTo: v.assignedTo ?? actor.id });
      return this.find(q, null, id);
    });
  }

  async update(actor: PersonActor, id: string, v: z.infer<typeof updateTaskInput>): Promise<Task> {
    return this.db.tx(async (q) => {
      await this.find(q, actor.user, id);
      if (v.assignedTo) await assertActive(q, v.assignedTo);
      await q.query(
        `update tasks set title = coalesce($2, title), due_at = coalesce($3, due_at), assigned_to = coalesce($4, assigned_to),
                done_at = case when $5::boolean is null then done_at when $5 then coalesce(done_at, now()) end,
                done_by = case when $5::boolean is null then done_by when $5 then coalesce(done_by, $6) end where id = $1`,
        [id, v.title ?? null, v.dueAt ?? null, v.assignedTo ?? null, v.done ?? null, actor.id],
      );
      await this.audit.record(q, actor, v.done ? 'tarea.hecha' : 'tarea.modificada', { entity: 'task', id }, { fields: Object.keys(v) });
      return this.find(q, null, id);
    });
  }

  private async find(q: Queryable, viewer: User | null, id: string): Promise<Task> {
    const { rows } = await q.query<Task>(`${SELECT} and t.id = $3`, [...(viewer ? viewerParams(viewer) : [true, null]), id]);
    if (!rows[0]) throw new NotFoundException('Tarea no encontrada o de otra persona');
    return rows[0];
  }
}

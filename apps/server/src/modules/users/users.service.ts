import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Role, User } from '@nexus/contracts';
import { CONFIG, type Config } from '../../common/config.js';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { AuthClient } from '../auth/auth.client.js';
import { USER_COLUMNS } from './users.repository.js';

@Injectable()
export class UsersService {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(Db) private readonly db: Db,
    @Inject(AuthClient) private readonly auth: AuthClient,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(): Promise<User[]> {
    return (await this.db.query<User>(`select ${USER_COLUMNS} from users order by name, id`)).rows;
  }

  /** Crea la persona y devuelve el enlace para que el propietario se lo entregue. */
  async create(actor: Actor | 'system', input: { email: string; name: string; role: Role }) {
    const { rows } = await this.db.query<User>(
      `insert into users (email, name, role) values ($1, $2, $3) on conflict (email) do nothing returning ${USER_COLUMNS}`,
      [input.email, input.name, input.role],
    );
    const user = rows[0];
    if (!user) throw new ConflictException('Ya existe una persona con ese correo');
    await this.audit.record(this.db, actor, 'usuario.creado', { entity: 'user', id: user.id }, { role: user.role });
    // Si la identidad fallase aquí, la persona queda invitada y «accessLink» lo reintenta.
    return { user, link: await this.issueLink(user, null) };
  }

  /**
   * Reenvía la invitación o recupera el acceso. Recuperarlo borra el doble
   * factor: cubre también la pérdida del teléfono.
   */
  async accessLink(actor: Actor | 'system', id: string) {
    const { rows } = await this.db.query<User & { authUserId: string | null }>(
      `select ${USER_COLUMNS}, auth_user_id "authUserId" from users where id = $1`,
      [id],
    );
    const user = rows[0];
    if (!user) throw new NotFoundException('Persona no encontrada');
    if (user.status === 'disabled') throw new BadRequestException('Reactiva primero a esta persona');
    const link = await this.issueLink(user, user.authUserId);
    await this.audit.record(this.db, actor, 'usuario.enlace_acceso', { entity: 'user', id });
    return { user, link };
  }

  async update(actor: Actor, id: string, change: { role?: Role | undefined; disabled?: boolean | undefined }): Promise<User> {
    return this.db.tx(async (q) => {
      // Bloquea a los propietarios para que dos cambios a la vez no dejen cero.
      await q.query(`select id from users where role = 'propietario' order by id for update`);
      const before = await this.lock(q, id);
      const status = change.disabled === undefined ? before.status : change.disabled ? 'disabled'
        : before.status !== 'disabled' ? before.status : 'active';
      const { rows } = await q.query<User>(
        `update users set role = $2, status = $3 where id = $1 returning ${USER_COLUMNS}`,
        [id, change.role ?? before.role, status],
      );
      const owners = await q.query<{ n: number }>(
        `select count(*) n from users where role = 'propietario' and status = 'active'`,
      );
      if (!owners.rows[0]?.n) throw new ConflictException('Debe quedar al menos un propietario activo');
      await this.audit.record(q, actor, 'usuario.modificado', { entity: 'user', id }, {
        before: { role: before.role, status: before.status },
        after: { role: rows[0]!.role, status: rows[0]!.status },
      });
      return rows[0]!;
    });
  }

  private async lock(q: Queryable, id: string): Promise<User> {
    const { rows } = await q.query<User>(`select ${USER_COLUMNS} from users where id = $1 for update`, [id]);
    if (!rows[0]) throw new NotFoundException('Persona no encontrada');
    return rows[0];
  }

  private async issueLink(user: User, authUserId: string | null): Promise<string> {
    const type = user.status === 'invited' ? 'invite' : 'recovery';
    if (type === 'recovery' && authUserId) {
      await this.auth.removeAllFactors(authUserId);
      await this.db.query('update users set mfa_enrolled = false where id = $1', [user.id]);
    }
    const link = await this.auth.createLink(type, user.email);
    await this.db.query('update users set auth_user_id = $2 where id = $1', [user.id, link.authUserId]);
    // Tras «#» no llega a ningún servidor ni a sus registros.
    return `${this.config.WEB_ORIGIN}/acceso#tipo=${type}&clave=${encodeURIComponent(link.tokenHash)}`;
  }
}

import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Role, User } from '@nexus/contracts';
import { CONFIG, type Config } from '../../common/config.js';
import { Db, type Queryable } from '../../common/db.js';
import { AuditService, type Actor } from '../audit/audit.service.js';
import { AuthApiError, AuthClient } from '../auth/auth.client.js';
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
    return { user, link: await this.issueLink(user) };
  }

  /**
   * Reenvía la invitación o recupera el acceso. Recuperarlo borra el doble
   * factor, así que la persona queda fuera hasta usar el enlace: si no, quien
   * supiera la contraseña antigua podría registrar su propio teléfono.
   */
  async accessLink(actor: Actor | 'system', id: string) {
    if (actor !== 'system' && actor.id === id) throw new BadRequestException('Tu propio acceso lo restablece otro propietario');
    const { user, authUserId } = await this.db.tx(async (q) => {
      const before = await this.lock(q, id);
      if (before.status === 'disabled') throw new BadRequestException('Reactiva primero a esta persona');
      const { rows } = await q.query<User & { authUserId: string | null }>(
        `update users set status = 'invited', mfa_enrolled = false where id = $1
         returning ${USER_COLUMNS}, auth_user_id "authUserId"`,
        [id],
      );
      await this.audit.record(q, actor, 'usuario.enlace_acceso', { entity: 'user', id });
      const { authUserId, ...user } = rows[0]!;
      return { user, authUserId };
    });
    if (authUserId) await this.auth.removeAllFactors(authUserId);
    return { user, link: await this.issueLink(user) };
  }

  async update(actor: Actor, id: string, change: { role?: Role | undefined; disabled?: boolean | undefined }): Promise<User> {
    return this.db.tx(async (q) => {
      // Bloquea a los propietarios para que dos cambios a la vez no dejen cero.
      await q.query(`select id from users where role = 'propietario' order by id for update`);
      const before = await this.lock(q, id);
      // Quien vuelve necesita un enlace nuevo: su contraseña antigua no basta.
      const status = change.disabled === undefined ? before.status : change.disabled ? 'disabled'
        : before.status !== 'disabled' ? before.status : 'invited';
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

  private async issueLink(user: User): Promise<string> {
    let type: 'invite' | 'recovery' = 'invite';
    const link = await this.auth.createLink('invite', user.email).catch((error: unknown) => {
      // Ya usó una invitación alguna vez: le corresponde un enlace de recuperación.
      if (!(error instanceof AuthApiError && error.code === 'email_exists')) throw error;
      type = 'recovery';
      return this.auth.createLink('recovery', user.email);
    });
    await this.db.query('update users set auth_user_id = $2 where id = $1', [user.id, link.authUserId]);
    // Tras «#» no llega a ningún servidor ni a sus registros.
    return `${this.config.WEB_ORIGIN}/acceso#tipo=${type}&clave=${encodeURIComponent(link.tokenHash)}`;
  }
}

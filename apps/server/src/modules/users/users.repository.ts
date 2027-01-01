import { Inject, Injectable } from '@nestjs/common';
import type { User } from '@nexus/contracts';
import { Db } from '../../common/db.js';

export const USER_COLUMNS = `id, email, name, role, status, mfa_enrolled "mfaEnrolled"`;

@Injectable()
export class UsersRepository {
  constructor(@Inject(Db) private readonly db: Db) {}

  async findByAuthId(authUserId: string): Promise<User | null> {
    const { rows } = await this.db.query<User>(`select ${USER_COLUMNS} from users where auth_user_id = $1`, [authUserId]);
    return rows[0] ?? null;
  }

  /** La sesión es anterior a que la persona recuperase el acceso. */
  async isStale(id: string, issuedAt: number): Promise<boolean> {
    const { rowCount } = await this.db.query('select 1 from users where id = $1 and access_since > to_timestamp($2)', [id, issuedAt]);
    return Boolean(rowCount);
  }
}

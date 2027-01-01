import { BadRequestException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Me } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { AuditService } from '../audit/audit.service.js';
import { UsersRepository } from '../users/users.repository.js';
import type { CurrentSession } from './access.js';
import { AuthApiError, AuthClient, type Tokens } from './auth.client.js';
import { needsMfa } from './auth.guard.js';
import { Throttle } from './throttle.js';

const BAD_LOGIN = 'Correo o contraseña incorrectos';

@Injectable()
export class AuthService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuthClient) private readonly auth: AuthClient,
    @Inject(UsersRepository) private readonly users: UsersRepository,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Throttle) private readonly throttle: Throttle,
  ) {}

  async login(email: string, password: string, ip: string): Promise<Tokens> {
    await this.throttle.hit('login', [[email, 10], [ip, 50]]);
    let tokens: Tokens;
    try {
      tokens = await this.auth.login(email, password);
    } catch (error) {
      if (error instanceof AuthApiError && error.getStatus() !== 429) throw new UnauthorizedException(BAD_LOGIN);
      throw error;
    }
    const claims = await this.auth.verify(tokens.access_token);
    const user = claims && (await this.users.findByAuthId(claims.sub));
    if (user?.status !== 'active') {
      await this.auth.logout(tokens.access_token).catch(() => undefined);
      throw new UnauthorizedException(BAD_LOGIN);
    }
    await this.audit.record(this.db, { id: user.id, ip }, 'sesion.contraseña_correcta');
    return tokens;
  }

  /** Primer acceso o recuperación: el enlace sirve una vez y fija la contraseña. */
  async acceptInvitation(type: 'invite' | 'recovery', tokenHash: string, password: string, ip: string): Promise<Tokens> {
    await this.throttle.hit('invitacion', [[ip, 50]]);
    let tokens: Tokens & { user: { id: string } };
    try {
      tokens = await this.auth.redeemLink(type, tokenHash);
    } catch (error) {
      if (error instanceof AuthApiError) throw new BadRequestException('El enlace no es válido o ya se usó. Pide otro.');
      throw error;
    }
    const user = await this.users.findByAuthId(tokens.user.id);
    if (!user || user.status === 'disabled') throw new BadRequestException('El enlace no es válido o ya se usó. Pide otro.');
    try {
      await this.auth.setPassword(tokens.access_token, password);
    } catch (error) {
      // Al recuperar el acceso se puede repetir la contraseña que ya se tenía.
      if (!(error instanceof AuthApiError && error.code === 'same_password')) throw error;
    }
    // Cambiar la contraseña ya cierra las demás sesiones; repetir la misma, no.
    await this.auth.logoutOthers(tokens.access_token);
    const claims = await this.auth.verify(tokens.access_token);
    if (!claims) throw new UnauthorizedException('Inicia sesión');
    await this.db.tx(async (q) => {
      await q.query(`update users set status = 'active', access_since = to_timestamp($2) where id = $1 and status <> 'disabled'`, [user.id, claims.issuedAt]);
      await this.audit.record(q, { id: user.id, ip }, 'usuario.acceso_creado', { entity: 'user', id: user.id });
    });
    return tokens;
  }

  me(session: CurrentSession): Me {
    const { user, aal2 } = session;
    const pending = needsMfa(user) && !aal2;
    return { user, session: !pending ? 'complete' : user.mfaEnrolled ? 'mfa_verify' : 'mfa_enroll' };
  }

  async enrollMfa(session: CurrentSession) {
    const factors = await this.auth.factors(session.accessToken);
    if (factors.some((f) => f.status === 'verified')) throw new BadRequestException('Ya tienes doble factor');
    // Restos de intentos sin terminar.
    for (const f of factors) await this.auth.unenroll(session.accessToken, f.id);
    const { id, totp } = await this.auth.enroll(session.accessToken);
    return { factorId: id, qrCode: totp.qr_code, secret: totp.secret };
  }

  async verifyMfa(session: CurrentSession, code: string, factorId?: string): Promise<Tokens> {
    await this.throttle.hit('mfa', [[session.user.id, 10]]);
    const id = factorId ?? (await this.auth.factors(session.accessToken)).find((f) => f.status === 'verified')?.id;
    if (!id) throw new BadRequestException('Primero configura el doble factor');
    let tokens: Tokens;
    try {
      tokens = await this.auth.verifyFactor(session.accessToken, id, code);
    } catch (error) {
      if (error instanceof AuthApiError && error.getStatus() !== 429) throw new UnauthorizedException('Código incorrecto');
      throw error;
    }
    await this.db.tx(async (q) => {
      await q.query('update users set mfa_enrolled = true where id = $1', [session.user.id]);
      await this.audit.record(q, { id: session.user.id, ip: session.ip }, 'sesion.doble_factor_correcto');
    });
    return tokens;
  }
}

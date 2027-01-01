import { ForbiddenException, Inject, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { MFA_ROLES, type User } from '@nexus/contracts';
import { CONFIG, type Config } from '../../common/config.js';
import { UsersRepository } from '../users/users.repository.js';
import { ACCESS, type Access, type SessionRequest } from './access.js';
import { AuthClient } from './auth.client.js';
import { ACCESS_COOKIE, readCookie } from './cookies.js';

export function needsMfa(user: User): boolean {
  return user.mfaEnrolled || MFA_ROLES.includes(user.role);
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(AuthClient) private readonly auth: AuthClient,
    @Inject(UsersRepository) private readonly users: UsersRepository,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<SessionRequest>();

    const access = this.reflector.get<Access | undefined>(ACCESS, ctx.getHandler());
    if (access?.level === 'webhook') return true;

    // La sesión va en una cookie: una escritura solo se acepta desde nuestra web.
    if (!['GET', 'HEAD'].includes(req.method) && req.get('origin') !== this.config.WEB_ORIGIN) {
      throw new ForbiddenException('Origen no permitido');
    }

    if (access?.level === 'public') return true;

    const token = readCookie(req, ACCESS_COOKIE);
    const claims = token ? await this.auth.verify(token) : null;
    // Se consulta en cada petición: desactivar a alguien surte efecto al momento.
    const user = claims ? await this.users.findByAuthId(claims.sub) : null;
    const current = token && claims && user?.status === 'active' && !(await this.users.isStale(user.id, claims.issuedAt));
    if (!current) throw new UnauthorizedException('Inicia sesión');

    req.session = { user, authUserId: claims.sub, accessToken: token, aal2: claims.aal2, ip: req.ip };
    if (access?.level === 'partial') return true;

    if (needsMfa(user) && !claims.aal2) {
      throw new ForbiddenException({ message: 'Falta el doble factor', code: 'mfa_required' });
    }
    if (!access || !access.roles.includes(user.role)) throw new ForbiddenException('No tienes permiso');
    return true;
  }
}

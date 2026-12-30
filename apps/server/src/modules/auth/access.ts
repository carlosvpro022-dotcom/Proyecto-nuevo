import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { Role, User } from '@nexus/contracts';
import type { Request } from 'express';

/** Toda ruta declara su acceso con uno de estos tres; si no, se deniega. */
export type Access = { level: 'public' } | { level: 'partial' } | { level: 'full'; roles: readonly Role[] };
export const ACCESS = 'nexus:access';

/** Sin sesión. */
export const Public = () => SetMetadata(ACCESS, { level: 'public' } satisfies Access);
/** Con contraseña, aunque falte el doble factor. Solo para completar el acceso. */
export const PartialSession = () => SetMetadata(ACCESS, { level: 'partial' } satisfies Access);
/** Sesión completa y uno de estos roles. */
export const Roles = (...roles: Role[]) => SetMetadata(ACCESS, { level: 'full', roles } satisfies Access);

export interface CurrentSession {
  user: User;
  authUserId: string;
  accessToken: string;
  aal2: boolean;
  ip: string | undefined;
}
export type SessionRequest = Request & { session?: CurrentSession };

export const Session = createParamDecorator((_: unknown, ctx: ExecutionContext): CurrentSession => {
  const session = ctx.switchToHttp().getRequest<SessionRequest>().session;
  if (!session) throw new Error('Ruta sin sesión');
  return session;
});

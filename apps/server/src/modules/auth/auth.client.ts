import { HttpException, Inject, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { CONFIG, type Config } from '../../common/config.js';

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export interface Factor {
  id: string;
  status: 'verified' | 'unverified';
  factor_type: string;
}

export class AuthApiError extends HttpException {
  constructor(status: number, readonly code: string) {
    super({ message: 'El servicio de identidad rechazó la operación', code }, status);
  }
}

const SESSION_GONE = new Set(['session_not_found', 'session_expired', 'user_not_found', 'bad_jwt', 'no_authorization']);

/** Cliente de la API de identidad de Supabase (GoTrue). Solo lo usa el servidor. */
@Injectable()
export class AuthClient {
  private readonly keys;

  constructor(@Inject(CONFIG) private readonly config: Config) {
    this.keys = createRemoteJWKSet(new URL(`${config.AUTH_URL}/.well-known/jwks.json`));
  }

  async verify(token: string): Promise<{ sub: string; aal2: boolean; issuedAt: number } | null> {
    try {
      const { payload } = await jwtVerify(token, this.keys, {
        issuer: this.config.AUTH_URL,
        audience: 'authenticated',
        algorithms: ['ES256', 'RS256'],
      });
      return payload.sub ? { sub: payload.sub, aal2: payload['aal'] === 'aal2', issuedAt: payload.iat ?? 0 } : null;
    } catch (error) {
      // Un token malo es «sin sesión»; no poder comprobarlo es una avería.
      const code = (error as { code?: string }).code ?? '';
      if (code.startsWith('ERR_J') && code !== 'ERR_JWKS_TIMEOUT') return null;
      throw new ServiceUnavailableException('No se puede comprobar la sesión');
    }
  }

  login(email: string, password: string) {
    return this.call<Tokens>('POST', '/token?grant_type=password', { body: { email, password } });
  }
  refresh(refreshToken: string) {
    return this.call<Tokens>('POST', '/token?grant_type=refresh_token', { body: { refresh_token: refreshToken } });
  }
  logout(token: string) {
    return this.call('POST', '/logout?scope=local', { token });
  }
  /** Cierra las demás sesiones de la misma persona. */
  logoutOthers(token: string) {
    return this.call('POST', '/logout?scope=others', { token });
  }
  redeemLink(type: 'invite' | 'recovery', tokenHash: string) {
    return this.call<Tokens & { user: { id: string } }>('POST', '/verify', { body: { type, token_hash: tokenHash } });
  }
  setPassword(token: string, password: string) {
    return this.call('PUT', '/user', { token, body: { password } });
  }
  async factors(token: string): Promise<Factor[]> {
    return (await this.call<{ factors?: Factor[] }>('GET', '/user', { token })).factors ?? [];
  }
  enroll(token: string) {
    return this.call<{ id: string; totp: { qr_code: string; secret: string } }>('POST', '/factors', {
      token,
      body: { factor_type: 'totp', friendly_name: `nexus-${Date.now()}` },
    });
  }
  unenroll(token: string, factorId: string) {
    return this.call('DELETE', `/factors/${encodeURIComponent(factorId)}`, { token });
  }
  async verifyFactor(token: string, factorId: string, code: string): Promise<Tokens> {
    const path = `/factors/${encodeURIComponent(factorId)}`;
    const challenge = await this.call<{ id: string }>('POST', `${path}/challenge`, { token });
    return this.call<Tokens>('POST', `${path}/verify`, { token, body: { challenge_id: challenge.id, code } });
  }

  // ─── Administración, con la clave secreta ─────────────────────────────────

  async createLink(type: 'invite' | 'recovery', email: string): Promise<{ authUserId: string; tokenHash: string }> {
    const link = await this.call<{ id: string; hashed_token: string }>('POST', '/admin/generate_link', {
      body: { type, email },
    });
    return { authUserId: link.id, tokenHash: link.hashed_token };
  }
  async removeAllFactors(authUserId: string): Promise<void> {
    const path = `/admin/users/${encodeURIComponent(authUserId)}/factors`;
    const factors = (await this.call<Factor[] | null>('GET', path)) ?? [];
    for (const f of factors) await this.call('DELETE', `${path}/${encodeURIComponent(f.id)}`);
  }

  private async call<T = unknown>(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.config.AUTH_URL + path, {
        method,
        headers: {
          apikey: this.config.AUTH_SECRET_KEY,
          authorization: `Bearer ${opts.token ?? this.config.AUTH_SECRET_KEY}`,
          'content-type': 'application/json',
        },
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ServiceUnavailableException('El servicio de identidad no responde');
    }
    const data = (await res.json().catch(() => null)) as (T & { error_code?: string }) | null;
    if (res.ok) return data as T;
    if (res.status >= 500) throw new ServiceUnavailableException('El servicio de identidad falló');
    const code = data?.error_code ?? 'unknown';
    if (opts.token && SESSION_GONE.has(code)) throw new UnauthorizedException('Tu sesión se cerró. Entra de nuevo.');
    throw new AuthApiError(res.status, code);
  }
}

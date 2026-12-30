import type { CookieOptions, Request, Response } from 'express';
import type { Tokens } from './auth.client.js';

export const ACCESS_COOKIE = 'nexus_at';
export const REFRESH_COOKIE = 'nexus_rt';
const REFRESH_PATH = '/api/auth';

export function readCookie(req: Request, name: string): string | undefined {
  const value = (req.cookies as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : undefined;
}

function options(secure: boolean, path: string): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'strict', path };
}

export function setSession(res: Response, tokens: Tokens, secure: boolean): void {
  res.cookie(ACCESS_COOKIE, tokens.access_token, { ...options(secure, '/api'), maxAge: tokens.expires_in * 1000 });
  res.cookie(REFRESH_COOKIE, tokens.refresh_token, { ...options(secure, REFRESH_PATH), maxAge: 7 * 24 * 3600 * 1000 });
}

export function clearSession(res: Response, secure: boolean): void {
  res.clearCookie(ACCESS_COOKIE, options(secure, '/api'));
  res.clearCookie(REFRESH_COOKIE, options(secure, REFRESH_PATH));
}

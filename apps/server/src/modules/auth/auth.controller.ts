import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { acceptInvitationInput, loginInput, mfaVerifyInput } from '@nexus/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { CONFIG, type Config } from '../../common/config.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { PartialSession, Public, Session, type CurrentSession } from './access.js';
import { AuthApiError, AuthClient } from './auth.client.js';
import { AuthService } from './auth.service.js';
import { ACCESS_COOKIE, clearSession, REFRESH_COOKIE, setSession } from './cookies.js';

@Controller('auth')
export class AuthController {
  private readonly secure: boolean;

  constructor(
    @Inject(CONFIG) config: Config,
    @Inject(AuthService) private readonly service: AuthService,
    @Inject(AuthClient) private readonly auth: AuthClient,
  ) {
    this.secure = config.WEB_ORIGIN.startsWith('https://');
  }

  @Post('login')
  @Public()
  @HttpCode(204)
  async login(
    @Body(new ZodPipe(loginInput)) body: z.infer<typeof loginInput>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    setSession(res, await this.service.login(body.email, body.password, req.ip ?? ''), this.secure);
  }

  @Post('invitation')
  @Public()
  @HttpCode(204)
  async accept(
    @Body(new ZodPipe(acceptInvitationInput)) body: z.infer<typeof acceptInvitationInput>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    setSession(res, await this.service.acceptInvitation(body.type, body.token, body.password, req.ip ?? ''), this.secure);
  }

  @Post('refresh')
  @Public()
  @HttpCode(204)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token: unknown = req.cookies?.[REFRESH_COOKIE];
    if (typeof token !== 'string') throw new UnauthorizedException('Inicia sesión');
    try {
      setSession(res, await this.auth.refresh(token), this.secure);
    } catch (error) {
      if (!(error instanceof AuthApiError) || error.getStatus() === 429) throw error;
      clearSession(res, this.secure);
      throw new UnauthorizedException('Inicia sesión');
    }
  }

  @Post('logout')
  @Public()
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token: unknown = req.cookies?.[ACCESS_COOKIE];
    if (typeof token === 'string') await this.auth.logout(token).catch(() => undefined);
    clearSession(res, this.secure);
  }

  @Get('me')
  @PartialSession()
  me(@Session() session: CurrentSession) {
    return this.service.me(session);
  }

  @Post('mfa/enroll')
  @PartialSession()
  enroll(@Session() session: CurrentSession) {
    return this.service.enrollMfa(session);
  }

  @Post('mfa/verify')
  @PartialSession()
  @HttpCode(204)
  async verify(
    @Session() session: CurrentSession,
    @Body(new ZodPipe(mfaVerifyInput)) body: z.infer<typeof mfaVerifyInput>,
    @Res({ passthrough: true }) res: Response,
  ) {
    setSession(res, await this.service.verifyMfa(session, body.code, body.factorId), this.secure);
  }
}

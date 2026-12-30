import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { approveInput, createProposalInput, rejectInput, resolveInput, ROLES, type CreateProposal } from '@nexus/contracts';
import type { z } from 'zod';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { ProposalsService } from './proposals.service.js';

const actor = (s: CurrentSession) => ({ id: s.user.id, ip: s.ip, user: s.user });

/** Entran todos los roles; el servicio decide según el tipo de operación. */
@Controller('proposals')
export class ProposalsController {
  constructor(@Inject(ProposalsService) private readonly proposals: ProposalsService) {}

  @Get()
  @Roles(...ROLES)
  list(@Session() s: CurrentSession) {
    return this.proposals.list(s.user);
  }

  @Get(':id')
  @Roles(...ROLES)
  get(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.proposals.get(s.user, id);
  }

  @Post()
  @Roles(...ROLES)
  propose(@Session() s: CurrentSession, @Body(new ZodPipe(createProposalInput)) body: CreateProposal) {
    return this.proposals.propose(actor(s), body);
  }

  @Post(':id/approve')
  @Roles(...ROLES)
  @HttpCode(200)
  approve(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(approveInput)) body: z.infer<typeof approveInput>,
  ) {
    return this.proposals.approve(actor(s), id, body.payloadHash);
  }

  @Post(':id/reject')
  @Roles(...ROLES)
  @HttpCode(200)
  reject(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(rejectInput)) body: z.infer<typeof rejectInput>,
  ) {
    return this.proposals.reject(actor(s), id, body.reason);
  }

  @Post(':id/cancel')
  @Roles(...ROLES)
  @HttpCode(200)
  cancel(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.proposals.cancel(actor(s), id);
  }

  @Post(':id/resolve')
  @Roles(...ROLES)
  @HttpCode(200)
  resolve(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(resolveInput)) body: z.infer<typeof resolveInput>,
  ) {
    return this.proposals.resolve(actor(s), id, body.result, body.note);
  }
}

import { Body, Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import {
  assignInput, conversationQuery, newConversationInput, ROLES, sendMessageInput, updateConversationInput, type SendMessage,
} from '@nexus/contracts';
import { z } from 'zod';
import { ZodPipe } from '../../common/zod.pipe.js';
import { ProposalsService } from '../approvals/proposals.service.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { ConversationsService } from './conversations.service.js';

const actor = (s: CurrentSession) => ({ id: s.user.id, ip: s.ip, user: s.user });
const page = z.object({ before: z.uuid().optional() });

@Controller('conversations')
export class ConversationsController {
  constructor(
    @Inject(ConversationsService) private readonly conversations: ConversationsService,
    @Inject(ProposalsService) private readonly proposals: ProposalsService,
  ) {}

  @Get()
  @Roles(...ROLES)
  list(@Session() s: CurrentSession, @Query(new ZodPipe(conversationQuery)) filter: z.infer<typeof conversationQuery>) {
    return this.conversations.list(s.user, filter);
  }

  @Get('team')
  @Roles(...ROLES)
  team() {
    return this.conversations.team();
  }

  @Get('stats')
  @Roles('propietario', 'marketing')
  stats() {
    return this.conversations.stats();
  }

  @Post()
  @Roles(...ROLES)
  open(@Session() s: CurrentSession, @Body(new ZodPipe(newConversationInput)) body: z.infer<typeof newConversationInput>) {
    return this.conversations.open(actor(s), body.phone, body.name);
  }

  @Get(':id')
  @Roles(...ROLES)
  get(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.conversations.get(s.user, id);
  }

  @Patch(':id')
  @Roles(...ROLES)
  update(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateConversationInput)) body: z.infer<typeof updateConversationInput>,
  ) {
    return this.conversations.update(s.user, id, body);
  }

  @Get(':id/messages')
  @Roles(...ROLES)
  messages(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(page)) query: z.infer<typeof page>,
  ) {
    return this.conversations.messages(s.user, id, query.before);
  }

  @Get(':id/drafts')
  @Roles(...ROLES)
  drafts(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.proposals.drafts(s.user, id);
  }

  @Post(':id/messages')
  @Roles(...ROLES)
  send(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(sendMessageInput)) body: SendMessage,
  ) {
    return this.conversations.send(actor(s), id, body);
  }

  @Post(':id/assign')
  @Roles(...ROLES)
  @HttpCode(200)
  assign(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(assignInput)) body: z.infer<typeof assignInput>,
  ) {
    return this.conversations.assign(actor(s), id, body.from, body.to);
  }

  @Post(':id/read')
  @Roles(...ROLES)
  @HttpCode(200)
  read(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.conversations.markRead(actor(s), id);
  }

  @Post(':id/unread')
  @Roles(...ROLES)
  @HttpCode(200)
  unread(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.conversations.markUnread(s.user, id);
  }
}

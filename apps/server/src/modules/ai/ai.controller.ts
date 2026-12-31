import { Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { aiCaseInput, aiRunInput, aiSettingsInput, knowledgeInput, ROLES, verdictInput, type AiCaseInput, type AiSettingsInput, type KnowledgeInput } from '@nexus/contracts';
import type { z } from 'zod';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { AiService } from './ai.service.js';

const actor = (s: CurrentSession) => ({ id: s.user.id, ip: s.ip, user: s.user });

@Controller('ai')
export class AiController {
  constructor(@Inject(AiService) private readonly ai: AiService) {}

  @Get('settings')
  @Roles('propietario', 'marketing')
  settings() {
    return this.ai.settings();
  }

  @Put('settings')
  @Roles('propietario')
  updateSettings(@Session() s: CurrentSession, @Body(new ZodPipe(aiSettingsInput)) body: AiSettingsInput) {
    return this.ai.updateSettings(actor(s), body);
  }

  @Get('runs')
  @Roles('propietario', 'marketing')
  runs() {
    return this.ai.runs();
  }

  @Get('knowledge')
  @Roles(...ROLES)
  knowledge() {
    return this.ai.knowledge();
  }

  @Post('knowledge')
  @Roles('propietario')
  addKnowledge(@Session() s: CurrentSession, @Body(new ZodPipe(knowledgeInput)) body: KnowledgeInput) {
    return this.ai.saveKnowledge(actor(s), null, body);
  }

  @Put('knowledge/:id')
  @Roles('propietario')
  saveKnowledge(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(knowledgeInput)) body: KnowledgeInput) {
    return this.ai.saveKnowledge(actor(s), id, body);
  }

  @Delete('knowledge/:id')
  @Roles('propietario')
  removeKnowledge(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.ai.removeKnowledge(actor(s), id);
  }

  @Get('conversations/:id')
  @Roles(...ROLES)
  conversation(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.ai.conversation(s.user, id);
  }

  @Post('conversations/:id/runs')
  @Roles(...ROLES)
  request(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(aiRunInput)) body: z.infer<typeof aiRunInput>) {
    return this.ai.request(actor(s), id, body.task);
  }

  @Get('conversations/:id/transcript')
  @Roles('propietario')
  transcript(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.ai.transcript(s.user, id);
  }

  @Get('cases')
  @Roles('propietario')
  cases() {
    return this.ai.cases();
  }

  @Post('cases')
  @Roles('propietario')
  addCase(@Session() s: CurrentSession, @Body(new ZodPipe(aiCaseInput)) body: AiCaseInput) {
    return this.ai.addCase(actor(s), body);
  }

  @Post('cases/runs')
  @Roles('propietario')
  @HttpCode(200)
  runCases(@Session() s: CurrentSession) {
    return this.ai.runCases(actor(s));
  }

  @Post('cases/:id/runs')
  @Roles('propietario')
  @HttpCode(200)
  runCase(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.ai.runCases(actor(s), id);
  }

  @Put('cases/:id/verdict')
  @Roles('propietario')
  judge(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(verdictInput)) body: z.infer<typeof verdictInput>) {
    return this.ai.judge(actor(s), id, body);
  }

  @Delete('cases/:id')
  @Roles('propietario')
  removeCase(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.ai.removeCase(actor(s), id);
  }
}

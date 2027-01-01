import { Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import {
  audienceInput, campaignActionInput, campaignInput, capsInput, creativeInput, lookupInput, marketingAiInput, massSendInput, resultsQuery, sendPreviewInput, strategyInput,
  type AudienceInput, type CampaignAction, type CampaignInput, type CapsInput, type CreativeInput, type LookupInput, type MarketingAiInput, type MassSendInput, type StrategyInput,
} from '@nexus/contracts';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AiService } from '../ai/ai.service.js';
import type { Actor } from '../audit/audit.service.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { CampaignsService } from './campaigns.service.js';
import { PlansService } from './plans.service.js';
import { ResultsService } from './results.service.js';
import { SendsService } from './sends.service.js';

const actor = (s: CurrentSession): Actor => ({ id: s.user.id, ip: s.ip });

/** Todo para propietario y marketing, salvo lo que solo decide el propietario. Ninguna ruta escribe en Meta. */
@Controller('marketing')
export class MarketingController {
  constructor(
    @Inject(PlansService) private readonly plans: PlansService,
    @Inject(CampaignsService) private readonly campaigns: CampaignsService,
    @Inject(ResultsService) private readonly resultsOf: ResultsService,
    @Inject(SendsService) private readonly sends: SendsService,
    @Inject(AiService) private readonly ai: AiService,
  ) {}

  @Get()
  @Roles('propietario', 'marketing')
  overview() {
    return this.plans.overview();
  }
  @Put('caps')
  @Roles('propietario')
  caps(@Session() s: CurrentSession, @Body(new ZodPipe(capsInput)) v: CapsInput) {
    return this.plans.setCaps(actor(s), v);
  }

  @Get('strategies')
  @Roles('propietario', 'marketing')
  strategies() {
    return this.plans.strategies();
  }
  @Post('strategies')
  @Roles('propietario', 'marketing')
  addStrategy(@Session() s: CurrentSession, @Body(new ZodPipe(strategyInput)) v: StrategyInput) {
    return this.plans.saveStrategy(actor(s), null, v);
  }
  @Put('strategies/:id')
  @Roles('propietario', 'marketing')
  saveStrategy(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(strategyInput)) v: StrategyInput) {
    return this.plans.saveStrategy(actor(s), id, v);
  }

  @Get('audiences')
  @Roles('propietario', 'marketing')
  audiences() {
    return this.plans.audiences();
  }
  @Post('audiences')
  @Roles('propietario', 'marketing')
  addAudience(@Session() s: CurrentSession, @Body(new ZodPipe(audienceInput)) v: AudienceInput) {
    return this.plans.saveAudience(actor(s), null, v);
  }
  @Put('audiences/:id')
  @Roles('propietario', 'marketing')
  saveAudience(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(audienceInput)) v: AudienceInput) {
    return this.plans.saveAudience(actor(s), id, v);
  }
  @Post('lookups')
  @Roles('propietario', 'marketing')
  lookup(@Body(new ZodPipe(lookupInput)) v: LookupInput) {
    return this.plans.lookup(v);
  }
  @Get('lookups/:id')
  @Roles('propietario', 'marketing')
  lookupResult(@Param('id', ParseUUIDPipe) id: string) {
    return this.plans.lookupResult(id);
  }

  @Get('creatives')
  @Roles('propietario', 'marketing')
  creatives() {
    return this.plans.creatives();
  }
  @Post('creatives')
  @Roles('propietario', 'marketing')
  addCreative(@Session() s: CurrentSession, @Body(new ZodPipe(creativeInput)) v: CreativeInput) {
    return this.plans.saveCreative(actor(s), null, v);
  }
  @Put('creatives/:id')
  @Roles('propietario', 'marketing')
  saveCreative(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(creativeInput)) v: CreativeInput) {
    return this.plans.saveCreative(actor(s), id, v);
  }

  @Get('campaigns')
  @Roles('propietario', 'marketing')
  list() {
    return this.campaigns.list();
  }
  @Post('campaigns')
  @Roles('propietario', 'marketing')
  add(@Session() s: CurrentSession, @Body(new ZodPipe(campaignInput)) v: CampaignInput) {
    return this.campaigns.save(actor(s), null, v);
  }
  @Put('campaigns/:id')
  @Roles('propietario', 'marketing')
  save(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(campaignInput)) v: CampaignInput) {
    return this.campaigns.save(actor(s), id, v);
  }
  @Delete('campaigns/:id')
  @Roles('propietario', 'marketing')
  remove(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.remove(actor(s), id);
  }
  /** Deja una propuesta: no crea, activa ni cambia nada. */
  @Post('campaigns/:id/actions')
  @Roles('propietario', 'marketing')
  propose(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(campaignActionInput)) v: CampaignAction) {
    return this.campaigns.propose(actor(s), id, v);
  }
  @Post('campaigns/:id/accept')
  @HttpCode(200)
  @Roles('propietario')
  accept(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.accept(actor(s), id);
  }

  @Get('results')
  @Roles('propietario', 'marketing')
  results(@Query(new ZodPipe(resultsQuery)) v: { from: string; to: string }) {
    return this.resultsOf.read(v.from, v.to);
  }
  @Get('recommendations')
  @Roles('propietario', 'marketing')
  recommendations() {
    return this.campaigns.recommendations();
  }
  @Post('recommendations/:id/prepare')
  @Roles('propietario', 'marketing')
  follow(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.follow(actor(s), id);
  }
  @Post('recommendations/:id/dismiss')
  @Roles('propietario', 'marketing')
  @HttpCode(200)
  dismiss(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.campaigns.dismiss(actor(s), id);
  }

  @Get('ai')
  @Roles('propietario', 'marketing')
  aiRuns() {
    return this.ai.marketing();
  }
  @Post('ai')
  @Roles('propietario', 'marketing')
  ask(@Session() s: CurrentSession, @Body(new ZodPipe(marketingAiInput)) v: MarketingAiInput) {
    return this.ai.requestMarketing(actor(s), v);
  }

  @Get('sends')
  @Roles('propietario', 'marketing')
  listSends() {
    return this.sends.list();
  }
  @Post('sends/preview')
  @Roles('propietario', 'marketing')
  @HttpCode(200)
  preview(@Body(new ZodPipe(sendPreviewInput)) v: { labelIds: string[] }) {
    return this.sends.preview(v.labelIds);
  }
  @Post('sends')
  @Roles('propietario', 'marketing')
  send(@Session() s: CurrentSession, @Body(new ZodPipe(massSendInput)) v: MassSendInput) {
    return this.sends.propose(actor(s), v);
  }
  @Post('sends/:id/pause')
  @Roles('propietario', 'marketing')
  @HttpCode(200)
  pause(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.sends.pause(actor(s), id);
  }
  @Post('sends/:id/resume')
  @Roles('propietario', 'marketing')
  @HttpCode(200)
  resume(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.sends.resume(actor(s), id);
  }
}

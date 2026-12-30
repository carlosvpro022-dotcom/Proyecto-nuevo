import { Body, Controller, Get, Inject, Put } from '@nestjs/common';
import { businessProfileInput, emergencyStopInput, messengerSettingsInput, ROLES } from '@nexus/contracts';
import type { z } from 'zod';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { SettingsService } from './settings.service.js';

@Controller('settings')
export class SettingsController {
  constructor(@Inject(SettingsService) private readonly settings: SettingsService) {}

  @Get('business')
  @Roles(...ROLES)
  profile() {
    return this.settings.profile();
  }

  @Put('business')
  @Roles('propietario')
  updateProfile(
    @Session() s: CurrentSession,
    @Body(new ZodPipe(businessProfileInput)) body: z.infer<typeof businessProfileInput>,
  ) {
    return this.settings.updateProfile({ id: s.user.id, ip: s.ip }, body);
  }

  @Get('messenger')
  @Roles(...ROLES)
  messenger() {
    return this.settings.messenger();
  }

  @Put('messenger')
  @Roles('propietario')
  updateMessenger(
    @Session() s: CurrentSession,
    @Body(new ZodPipe(messengerSettingsInput)) body: z.infer<typeof messengerSettingsInput>,
  ) {
    return this.settings.updateMessenger({ id: s.user.id, ip: s.ip }, body);
  }

  @Get('emergency-stop')
  @Roles(...ROLES)
  emergencyStop() {
    return this.settings.emergencyStop();
  }

  @Put('emergency-stop')
  @Roles('propietario')
  setEmergencyStop(
    @Session() s: CurrentSession,
    @Body(new ZodPipe(emergencyStopInput)) body: z.infer<typeof emergencyStopInput>,
  ) {
    return this.settings.setEmergencyStop({ id: s.user.id, ip: s.ip }, body.active, body.reason);
  }
}

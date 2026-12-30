import { Body, Controller, Delete, Get, Inject, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { contactLabelsInput, contactQuery, labelInput, ROLES, updateContactInput } from '@nexus/contracts';
import type { z } from 'zod';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { ContactsService } from './contacts.service.js';

const actor = (s: CurrentSession) => ({ id: s.user.id, ip: s.ip, user: s.user });

@Controller()
export class ContactsController {
  constructor(@Inject(ContactsService) private readonly contacts: ContactsService) {}

  @Get('contacts')
  @Roles(...ROLES)
  list(@Session() s: CurrentSession, @Query(new ZodPipe(contactQuery)) query: z.infer<typeof contactQuery>) {
    return this.contacts.list(s.user, query.q, query.labelId);
  }

  @Patch('contacts/:id')
  @Roles(...ROLES)
  update(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateContactInput)) body: z.infer<typeof updateContactInput>,
  ) {
    return this.contacts.update(actor(s), id, body);
  }

  @Put('contacts/:id/labels')
  @Roles(...ROLES)
  setLabels(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(contactLabelsInput)) body: z.infer<typeof contactLabelsInput>,
  ) {
    return this.contacts.setLabels(actor(s), id, body.labelIds);
  }

  @Get('labels')
  @Roles(...ROLES)
  labels() {
    return this.contacts.labels();
  }

  @Post('labels')
  @Roles('propietario', 'marketing')
  create(@Session() s: CurrentSession, @Body(new ZodPipe(labelInput)) body: z.infer<typeof labelInput>) {
    return this.contacts.saveLabel(actor(s), body);
  }

  @Put('labels/:id')
  @Roles('propietario', 'marketing')
  save(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(labelInput)) body: z.infer<typeof labelInput>,
  ) {
    return this.contacts.saveLabel(actor(s), body, id);
  }

  @Delete('labels/:id')
  @Roles('propietario', 'marketing')
  remove(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.contacts.deleteLabel(actor(s), id);
  }
}

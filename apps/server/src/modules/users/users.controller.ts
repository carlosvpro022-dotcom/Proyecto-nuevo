import { Body, Controller, Get, Inject, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { createUserInput, updateUserInput } from '@nexus/contracts';
import type { z } from 'zod';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { UsersService } from './users.service.js';

@Controller('users')
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get()
  @Roles('propietario')
  list() {
    return this.users.list();
  }

  @Post()
  @Roles('propietario')
  create(@Session() s: CurrentSession, @Body(new ZodPipe(createUserInput)) body: z.infer<typeof createUserInput>) {
    return this.users.create({ id: s.user.id, ip: s.ip }, body);
  }

  @Patch(':id')
  @Roles('propietario')
  update(
    @Session() s: CurrentSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(updateUserInput)) body: z.infer<typeof updateUserInput>,
  ) {
    return this.users.update({ id: s.user.id, ip: s.ip }, id, body);
  }

  @Post(':id/access-link')
  @Roles('propietario')
  accessLink(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.users.accessLink({ id: s.user.id, ip: s.ip }, id);
  }
}

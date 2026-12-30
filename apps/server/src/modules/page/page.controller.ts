import { Body, Controller, Get, Inject, Post } from '@nestjs/common';
import { pageActionInput, type PageAction } from '@nexus/contracts';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { PageService } from './page.service.js';

@Controller('page')
export class PageController {
  constructor(@Inject(PageService) private readonly page: PageService) {}

  @Get()
  @Roles('propietario', 'marketing')
  read() {
    return this.page.read();
  }

  @Post('actions')
  @Roles('propietario', 'marketing')
  propose(@Session() s: CurrentSession, @Body(new ZodPipe(pageActionInput)) body: PageAction) {
    return this.page.propose({ id: s.user.id, ip: s.ip }, body);
  }
}

import { Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, PayloadTooLargeException, Post, Put, Query, Req, Res } from '@nestjs/common';
import {
  cancelSaleInput, consentInput, createOpportunityInput, createTaskInput, importQuery, loseInput, MAX_IMPORT_BYTES, opportunityQuery, pipelineInput,
  productInput, ROLES, saleInput, salesQuery, taskQuery, updateOpportunityInput, updateTaskInput, type SaleInput,
} from '@nexus/contracts';
import type { Request, Response } from 'express';
import { pipeline } from 'node:stream/promises';
import type { z } from 'zod';
import { Db } from '../../common/db.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { ContactsService } from '../conversations/contacts.service.js';
import { ConsentsService } from './consents.service.js';
import { ImportService } from './import.service.js';
import { OpportunitiesService } from './opportunities.service.js';
import { PrivacyService } from './privacy.service.js';
import { SalesService } from './sales.service.js';
import { TasksService } from './tasks.service.js';

const actor = (s: CurrentSession) => ({ id: s.user.id, ip: s.ip, user: s.user });
const Id = () => Param('id', ParseUUIDPipe);

@Controller()
export class CrmController {
  constructor(
    @Inject(OpportunitiesService) private readonly opportunities: OpportunitiesService,
    @Inject(TasksService) private readonly tasks: TasksService,
    @Inject(SalesService) private readonly sales: SalesService,
  ) {}

  @Get('pipeline')
  @Roles(...ROLES)
  stages() {
    return this.opportunities.stages();
  }

  @Put('pipeline')
  @Roles('propietario', 'marketing')
  saveStages(@Session() s: CurrentSession, @Body(new ZodPipe(pipelineInput)) body: z.infer<typeof pipelineInput>) {
    return this.opportunities.saveStages(actor(s), body);
  }

  @Get('opportunities')
  @Roles(...ROLES)
  list(@Session() s: CurrentSession, @Query(new ZodPipe(opportunityQuery)) query: z.infer<typeof opportunityQuery>) {
    return this.opportunities.list(s.user, query);
  }

  @Post('opportunities')
  @Roles(...ROLES)
  create(@Session() s: CurrentSession, @Body(new ZodPipe(createOpportunityInput)) body: z.infer<typeof createOpportunityInput>) {
    return this.opportunities.create(actor(s), body);
  }

  @Get('opportunities/:id')
  @Roles(...ROLES)
  get(@Session() s: CurrentSession, @Id() id: string) {
    return this.opportunities.get(s.user, id);
  }

  @Patch('opportunities/:id')
  @Roles(...ROLES)
  update(@Session() s: CurrentSession, @Id() id: string, @Body(new ZodPipe(updateOpportunityInput)) body: z.infer<typeof updateOpportunityInput>) {
    return this.opportunities.update(actor(s), id, body);
  }

  @Post('opportunities/:id/lose')
  @Roles(...ROLES)
  @HttpCode(200)
  lose(@Session() s: CurrentSession, @Id() id: string, @Body(new ZodPipe(loseInput)) body: z.infer<typeof loseInput>) {
    return this.opportunities.lose(actor(s), id, body.reason);
  }

  @Post('opportunities/:id/reopen')
  @Roles(...ROLES)
  @HttpCode(200)
  reopen(@Session() s: CurrentSession, @Id() id: string) {
    return this.opportunities.reopen(actor(s), id);
  }

  @Get('tasks')
  @Roles(...ROLES)
  listTasks(@Session() s: CurrentSession, @Query(new ZodPipe(taskQuery)) query: z.infer<typeof taskQuery>) {
    return this.tasks.list(s.user, query);
  }

  @Post('tasks')
  @Roles(...ROLES)
  createTask(@Session() s: CurrentSession, @Body(new ZodPipe(createTaskInput)) body: z.infer<typeof createTaskInput>) {
    return this.tasks.create(actor(s), body);
  }

  @Patch('tasks/:id')
  @Roles(...ROLES)
  updateTask(@Session() s: CurrentSession, @Id() id: string, @Body(new ZodPipe(updateTaskInput)) body: z.infer<typeof updateTaskInput>) {
    return this.tasks.update(actor(s), id, body);
  }

  @Get('products')
  @Roles(...ROLES)
  products() {
    return this.sales.products();
  }

  @Post('products')
  @Roles('propietario', 'marketing')
  createProduct(@Session() s: CurrentSession, @Body(new ZodPipe(productInput)) body: z.infer<typeof productInput>) {
    return this.sales.saveProduct(actor(s), body);
  }

  @Put('products/:id')
  @Roles('propietario', 'marketing')
  saveProduct(@Session() s: CurrentSession, @Id() id: string, @Body(new ZodPipe(productInput)) body: z.infer<typeof productInput>) {
    return this.sales.saveProduct(actor(s), body, id);
  }

  @Get('sales')
  @Roles(...ROLES)
  listSales(@Session() s: CurrentSession, @Query(new ZodPipe(salesQuery)) query: z.infer<typeof salesQuery>) {
    return this.sales.list(s.user, query);
  }

  @Post('sales')
  @Roles(...ROLES)
  createSale(@Session() s: CurrentSession, @Body(new ZodPipe(saleInput)) body: SaleInput) {
    return this.sales.create(actor(s), body);
  }

  @Post('sales/:id/cancel')
  @Roles('propietario', 'marketing')
  @HttpCode(200)
  cancelSale(@Session() s: CurrentSession, @Id() id: string, @Body(new ZodPipe(cancelSaleInput)) body: z.infer<typeof cancelSaleInput>) {
    return this.sales.cancel(actor(s), id, body.reason);
  }
}

/** Datos personales: permisos, importación, copia y borrado. */
@Controller('contacts')
export class PersonalDataController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(ContactsService) private readonly contacts: ContactsService,
    @Inject(ConsentsService) private readonly consents: ConsentsService,
    @Inject(ImportService) private readonly importer: ImportService,
    @Inject(PrivacyService) private readonly privacy: PrivacyService,
  ) {}

  /** El cuerpo es el archivo CSV tal cual. */
  @Post('import')
  @Roles('propietario', 'marketing')
  @HttpCode(200)
  async import(@Session() s: CurrentSession, @Req() req: Request, @Query(new ZodPipe(importQuery)) query: z.infer<typeof importQuery>) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_IMPORT_BYTES) throw new PayloadTooLargeException('El archivo pasa de 5 MB: divídelo');
      chunks.push(chunk);
    }
    return this.importer.run(actor(s), Buffer.concat(chunks), query.prefix, query.apply);
  }

  @Post(':id/consents')
  @Roles(...ROLES)
  @HttpCode(200)
  consent(@Session() s: CurrentSession, @Id() id: string, @Body(new ZodPipe(consentInput)) body: z.infer<typeof consentInput>) {
    return this.db.tx(async (q) => {
      await this.contacts.find(q, s.user, id);
      await this.consents.record(q, actor(s), { contactId: id, source: 'equipo', ...body });
      return this.contacts.find(q, s.user, id);
    });
  }

  @Get(':id/export')
  @Roles('propietario')
  async export(@Session() s: CurrentSession, @Id() id: string, @Res() res: Response) {
    const content = await this.privacy.export(actor(s), id);
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="datos-${id.slice(0, 8)}.zip"` });
    // Si falla un adjunto se corta la descarga: mejor ninguna copia que una incompleta.
    await pipeline(content, res).catch((e: Error) => console.error('[exportación]', e.message));
  }

  @Delete(':id')
  @Roles('propietario')
  erase(@Session() s: CurrentSession, @Id() id: string) {
    return this.privacy.erase(actor(s), id);
  }
}

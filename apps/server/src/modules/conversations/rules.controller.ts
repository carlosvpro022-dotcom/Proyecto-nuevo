import { Body, Controller, Delete, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { draftRuleInput, type DraftRule, type DraftRuleInput } from '@nexus/contracts';
import { Db } from '../../common/db.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { Roles, Session, type CurrentSession } from '../auth/access.js';
import { RULE } from './rules.engine.js';

const FIELDS = ['name', 'kind', 'enabled', 'keyword', 'matchType', 'replyText', 'activeFrom', 'activeTo', 'priority'] as const;
const values = (r: DraftRuleInput) => FIELDS.map((f) => r[f]);

@Controller('rules')
export class RulesController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get()
  @Roles('propietario', 'marketing')
  async list() {
    return (await this.db.query<DraftRule>(`select ${RULE} from draft_rules order by priority desc, created_at`)).rows;
  }

  @Post()
  @Roles('propietario', 'marketing')
  create(@Session() s: CurrentSession, @Body(new ZodPipe(draftRuleInput)) body: DraftRuleInput) {
    return this.write(
      s,
      'creada',
      `insert into draft_rules (name, kind, enabled, keyword, match_type, reply_text, active_from, active_to, priority)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning ${RULE}`,
      values(body),
    );
  }

  @Put(':id')
  @Roles('propietario', 'marketing')
  save(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(draftRuleInput)) body: DraftRuleInput) {
    return this.write(
      s,
      'modificada',
      `update draft_rules set name = $1, kind = $2, enabled = $3, keyword = $4, match_type = $5, reply_text = $6,
              active_from = $7, active_to = $8, priority = $9 where id = $10 returning ${RULE}`,
      [...values(body), id],
    );
  }

  @Delete(':id')
  @Roles('propietario', 'marketing')
  remove(@Session() s: CurrentSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.write(s, 'borrada', `delete from draft_rules where id = $1 returning ${RULE}`, [id]);
  }

  private write(s: CurrentSession, action: string, sql: string, params: unknown[]): Promise<DraftRule> {
    return this.db.tx(async (q) => {
      const { rows } = await q.query<DraftRule>(sql, params);
      if (!rows[0]) throw new NotFoundException('Regla no encontrada');
      await this.audit.record(q, { id: s.user.id, ip: s.ip }, `regla.${action}`, { entity: 'rule', id: rows[0].id }, { name: rows[0].name });
      return rows[0];
    });
  }
}

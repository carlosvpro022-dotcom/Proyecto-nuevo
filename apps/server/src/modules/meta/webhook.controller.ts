import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  Controller, ForbiddenException, Get, Header, HttpCode, Inject, Post, Query, Req, ServiceUnavailableException, UnauthorizedException,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request } from 'express';
import { WEBHOOK_CONFIG, type WebhookConfig } from '../../common/config.js';
import { Db } from '../../common/db.js';
import { Webhook } from '../auth/access.js';
import { QUEUES } from '../jobs/queues.js';

/** La aplicación de Meta es una: los canales comparten firma y comprobación. */
@Controller(['webhooks/whatsapp', 'webhooks/facebook'])
export class WebhookController {
  constructor(
    @Inject(WEBHOOK_CONFIG) private readonly config: WebhookConfig,
    @Inject(Db) private readonly db: Db,
  ) {}

  /** Comprobación que hace Meta al dar de alta la dirección. */
  @Get()
  @Webhook()
  @Header('content-type', 'text/plain')
  verify(@Query() query: Record<string, unknown>) {
    const token = query['hub.verify_token'];
    const expected = this.config.META_VERIFY_TOKEN;
    if (!expected || typeof token !== 'string' || !same(token, expected)) throw new ForbiddenException();
    const challenge = query['hub.challenge'];
    return typeof challenge === 'string' ? challenge : '';
  }

  /**
   * Guarda el aviso y solo entonces contesta 200. Si no se puede guardar, el
   * error hace que Meta lo reintente, durante 7 días.
   */
  @Post()
  @Webhook()
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>) {
    const secret = this.config.META_APP_SECRET;
    if (!secret) throw new ServiceUnavailableException('Meta no está conectada');
    const raw = req.rawBody;
    const signature = req.get('x-hub-signature-256') ?? '';
    if (!raw || !same(signature, `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`)) {
      throw new UnauthorizedException('Firma inválida');
    }
    await this.db.tx(async (q) => {
      const { rows } = await q.query<{ id: string }>(
        'insert into webhook_events (hash, body) values ($1, $2) on conflict (hash) do nothing returning id',
        // PostgreSQL no admite el carácter nulo dentro de jsonb.
        [createHash('sha256').update(raw).digest('hex'), JSON.stringify(req.body).replaceAll('\\u0000', '')],
      );
      if (rows[0]) await q.query('insert into jobs_outbox (queue, ref_id) values ($1, $2)', [QUEUES.webhooks, rows[0].id]);
    });
    return 'ok';
  }
}

function same(a: string, b: string): boolean {
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
}

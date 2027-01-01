// Una Meta de mentira: contesta como la Graph API y firma los avisos igual.
import { createHmac, randomUUID } from 'node:crypto';
import http from 'node:http';
import { FakeAds } from './ads.js';

export interface Sent {
  path: string;
  body: any;
  id: string;
}

export interface PageCall {
  method: string;
  path: string;
  body: any;
  id: string;
}

const TEMPLATES = [
  {
    name: 'bienvenida', language: 'es', status: 'APPROVED', category: 'UTILITY',
    components: [{ type: 'BODY', text: 'Hola {{1}}, tu pedido {{2}} está listo.' }, { type: 'FOOTER', text: 'Gracias' }],
  },
  { name: 'oferta', language: 'es', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'BODY', text: 'Esta semana, 20 % menos' }] },
  { name: 'campana', language: 'es', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'BODY', text: 'Hola {{1}}, esta semana hay {{2}}' }] },
  { name: 'rechazada', language: 'es', status: 'REJECTED', category: 'MARKETING', components: [{ type: 'BODY', text: 'No' }] },
  {
    name: 'con_foto', language: 'es', status: 'APPROVED', category: 'MARKETING',
    components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Mira' }],
  },
];

export class FakeMeta {
  readonly ads = new FakeAds();
  readonly sent: Sent[] = [];
  readonly uploads: string[] = [];
  readonly media = new Map<string, { mime: string; bytes: Buffer }>();
  /** Todo lo que se escribe en la página o en Messenger. */
  readonly page: PageCall[] = [];
  /** Publicaciones que devuelve la lectura de la página. */
  posts: any[] = [];
  onPage: ((call: PageCall, res: http.ServerResponse) => boolean | Promise<boolean>) | undefined;
  /** Lo que Meta dice de cada credencial, según sea de prueba, página o anuncios. */
  credentials: Record<string, { is_valid: boolean; expires_at: number; data_access_expires_at?: number }> = {
    prueba: { is_valid: true, expires_at: 0 }, pagina: { is_valid: true, expires_at: 0 }, anuncios: { is_valid: true, expires_at: 0 },
  };
  /** Decide cada envío. Sin definir, acepta. */
  behaviour: ((sent: Sent, res: http.ServerResponse) => boolean | Promise<boolean>) | undefined;
  private readonly server = http.createServer((req, res) => void this.handle(req, res));

  constructor(private readonly port = 4555) {}

  start() {
    return new Promise<void>((resolve) => this.server.listen(this.port, '127.0.0.1', resolve));
  }
  stop() {
    this.server.closeAllConnections();
    return new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
  /** Mensajes, sin contar las confirmaciones de lectura. */
  get messages() {
    return this.sent.filter((s) => !s.body.status);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url!, 'http://meta');
    const path = url.pathname.replace('/v27.0', '');
    const reply = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));

    if (path === '/debug_token') {
      const d = this.credentials[url.searchParams.get('input_token')!.split('-')[2]!];
      return d && req.headers.authorization === 'Bearer 999|secreto-de-prueba' ? reply(200, { data: d }) : reply(400, { error: { message: 'No se puede consultar' } });
    }
    if (path === '/_enviados') return reply(200, this.messages);
    if (path === '/_pagina') return reply(200, this.page);
    if (path === '/_anuncios') return reply(200, { items: [...this.ads.items.values()], calls: this.ads.calls });
    // Los adjuntos de Messenger se descargan sin credencial, y no hay que mandarla.
    if (!req.headers.authorization?.startsWith('Bearer ') && !path.startsWith('/descarga/fb-')) return reply(401, { error: { message: 'Falta la credencial', code: 190 } });
    if (!req.headers['content-type']?.startsWith('multipart/')) {
      if (await this.ads.handle(req.method!, path, url.searchParams, raw.length ? JSON.parse(raw.toString()) : null, res)) return;
    }
    if (req.method === 'POST' && path === '/111/messages') {
      const sent = { path, body: JSON.parse(raw.toString()), id: `wamid.${randomUUID()}` };
      this.sent.push(sent);
      if (this.behaviour && !(await this.behaviour(sent, res))) return;
      return reply(200, sent.body.status ? { success: true } : { messages: [{ id: sent.id }] });
    }
    if (req.method === 'POST' && path === '/111/media') {
      this.uploads.push(raw.toString('latin1'));
      return reply(200, { id: 'subido-1' });
    }
    if (path === '/444') return reply(200, { name: 'Página de prueba' });
    if (path === '/444/published_posts') return reply(200, { data: this.posts });
    if (path.startsWith('/psid-')) return reply(200, { first_name: 'Marta', last_name: 'Ríos' });
    if (req.method === 'DELETE' || (req.method === 'POST' && /^\/(444|post|com)/.test(path))) {
      const multipart = req.headers['content-type']?.startsWith('multipart/');
      const call = { method: req.method, path, body: multipart ? raw.toString('utf8') : raw.length ? JSON.parse(raw.toString()) : null, id: randomUUID() };
      this.page.push(call);
      if (this.onPage && !(await this.onPage(call, res))) return;
      if (path === '/444/messages') return reply(200, { recipient_id: call.body.recipient.id, ...(call.body.message ? { message_id: `mid.${call.id}` } : {}) });
      if (path === '/444/message_attachments') return reply(200, { attachment_id: 'adjunto-1' });
      if (path === '/444/photos') return reply(200, { id: 'foto', post_id: `post-${call.id}` });
      if (path === '/444/feed') return reply(200, { id: `post-${call.id}` });
      if (path.endsWith('/comments')) return reply(200, { id: `com-${call.id}` });
      return reply(200, { success: true });
    }
    if (path === '/111') return reply(200, { display_phone_number: '+34 600 000 000', verified_name: 'Tienda', quality_rating: 'GREEN' });
    if (path === '/222/message_templates') {
      // En dos páginas, como hace Meta cuando hay muchas.
      const next = url.searchParams.get('after');
      return reply(200, next ? { data: TEMPLATES.slice(1) } : { data: TEMPLATES.slice(0, 1), paging: { next: 'x', cursors: { after: 'b' } } });
    }
    if (path === '/222/product_catalogs') return reply(200, { data: [{ id: '333' }] });
    if (path === '/333/products') {
      return reply(200, {
        data: ['Taza', 'Plato'].map((name, i) => ({ retailer_id: `sku-${i + 1}`, name, price: '10,00 €', availability: 'in stock' })),
      });
    }
    const download = /^\/descarga\/(.+)$/.exec(path);
    const media = this.media.get(download?.[1] ?? path.slice(1));
    if (media && download) return res.writeHead(200, { 'content-type': media.mime }).end(media.bytes);
    if (media) return reply(200, { url: `http://127.0.0.1:${this.port}/descarga${path}`, mime_type: media.mime });
    return reply(404, { error: { message: 'No existe', code: 100 } });
  }
}

/** Manda un aviso firmado a la API. */
export function webhook(apiUrl: string, value: object, opts: { secret?: string; field?: string } = {}): Promise<number> {
  return post(`${apiUrl}/api/webhooks/whatsapp`, opts.secret, {
    object: 'whatsapp_business_account',
    entry: [{ id: '222', changes: [{ field: opts.field ?? 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '111' }, ...value } }] }],
  });
}

/** Aviso de la página: `messaging` para Messenger y `feed` para publicaciones y comentarios. */
export function pageWebhook(apiUrl: string, entry: { messaging?: object[]; feed?: object }, pageId = '444'): Promise<number> {
  const { messaging, feed } = entry;
  return post(`${apiUrl}/api/webhooks/facebook`, undefined, {
    object: 'page',
    entry: [{ id: pageId, time: Date.now(), ...(messaging ? { messaging } : {}), ...(feed ? { changes: [{ field: 'feed', value: feed }] } : {}) }],
  });
}

async function post(address: string, secret: string | undefined, content: object): Promise<number> {
  const body = JSON.stringify(content);
  const signature = createHmac('sha256', secret ?? 'secreto-de-prueba').update(body).digest('hex');
  const res = await fetch(address, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${signature}` },
    body,
  });
  await res.text();
  return res.status;
}

export interface Customer {
  phone?: string;
  userId?: string;
  name: string;
}
let counter = Date.now();
export const newCustomer = (name = 'Clienta', withPhone = true): Customer => {
  counter++;
  return { name, userId: `ES.${counter}`, ...(withPhone ? { phone: `34${String(counter).slice(-9)}` } : {}) };
};

/** Mensaje entrante, con la forma que documenta Meta. */
export function inbound(from: Customer, content: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  const id = `wamid.in.${randomUUID()}`;
  const ids = { ...(from.phone ? { wa_id: from.phone } : {}), ...(from.userId ? { user_id: from.userId } : {}) };
  const value = {
    contacts: [{ profile: { name: from.name }, ...ids }],
    messages: [
      {
        ...(from.phone ? { from: from.phone } : {}),
        ...(from.userId ? { from_user_id: from.userId } : {}),
        id,
        timestamp: String(Math.floor(Date.now() / 1000)),
        ...(Object.keys(content).length ? content : { type: 'text', text: { body: 'Hola' } }),
        ...over,
      },
    ],
  };
  return { id, value };
}
export const text = (body: string) => ({ type: 'text', text: { body } });

export function statusOf(sent: Sent, status: string, extra: Record<string, unknown> = {}) {
  return {
    statuses: [
      {
        id: sent.id, status, timestamp: String(Math.floor(Date.now() / 1000)),
        ...(sent.body.to ? { recipient_id: sent.body.to } : { recipient_user_id: sent.body.recipient }),
        biz_opaque_callback_data: sent.body.biz_opaque_callback_data,
        ...extra,
      },
    ],
  };
}

// Fase 3 de punta a punta: API, cola, worker, base de datos y almacén reales; Meta, simulada.
import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Conversation, FileInfo, Message, Proposal, WhatsAppLibrary } from '@nexus/contracts';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadMetaConfig, loadWebhookConfig } from '../src/common/config.js';
import { ExecutionService } from '../src/modules/approvals/execution.service.js';
import { InboundService } from '../src/modules/conversations/inbound.service.js';
import { keywordMatches, minutesOfDay, withinSchedule } from '../src/modules/conversations/rules.engine.js';
import { GraphWriter } from '../src/modules/outbound/graph.writer.js';
import { WorkerModule } from '../src/worker.module.js';
import { FakeMeta, inbound, newCustomer, statusOf, text, webhook, type Customer, type Sent } from './meta.js';
import { appPool, Client, createPerson, ORIGIN, startApi, token, until } from './support.js';

const db = appPool();
const meta = new FakeMeta();
const redis = new Redis(process.env['REDIS_URL']!);
let admin: pg.Client;
let app: NestExpressApplication;
let url: string;
let worker: INestApplicationContext;
let owner: Client;
let ana: Client;
let luis: Client;
const ids: Record<string, string> = {};

beforeAll(async () => {
  await redis.flushdb();
  await meta.start();
  admin = new pg.Client({ connectionString: process.env['MIGRATION_DATABASE_URL'], options: '-c search_path=nexus' });
  await admin.connect();
  ({ app, url } = await startApi());
  const as = async (key: string, role: 'propietario' | 'asesor') => {
    const p = await createPerson(db, role);
    ids[key] = p.id;
    await admin.query('update users set name = $2 where id = $1', [p.id, key]);
    return new Client(url, await token(p));
  };
  [owner, ana, luis] = [await as('Dueña', 'propietario'), await as('Ana', 'asesor'), await as('Luis', 'asesor')];
  const module = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
  module.useLogger(false);
  worker = await module.init();
  await until(async () => (await library()).templates.length > 0 && (await library()).products.length > 0, 'biblioteca');
});
beforeEach(() => {
  meta.behaviour = undefined;
});
afterAll(async () => {
  await worker.close();
  await app.close();
  await meta.stop();
  redis.disconnect();
  await admin.end();
  await db.end();
});

const library = async () => (await owner.call<WhatsAppLibrary>('GET', '/whatsapp')).body;
const processed = () =>
  until(async () => !(await db.query('select 1 from webhook_events where processed_at is null')).rowCount, 'avisos procesados');
async function receive(from: Customer, content?: Record<string, unknown>, over?: Record<string, unknown>) {
  const m = inbound(from, content, over);
  expect(await webhook(url, m.value)).toBe(200);
  await processed();
  return m;
}
async function status(value: object) {
  expect(await webhook(url, value)).toBe(200);
  await processed();
}
async function conversationOf(c: Customer, as = owner): Promise<Conversation> {
  const { rows } = await db.query(
    `select v.id from conversations v join contact_identities i on i.contact_id = v.contact_id where i.value = $1`,
    [c.userId ?? c.phone],
  );
  return (await as.call<Conversation>('GET', `/conversations/${rows[0]?.id}`)).body;
}
const messages = async (id: string, as = owner) => (await as.call<Message[]>('GET', `/conversations/${id}/messages`)).body;
const lastSeq = async (id: string) => Math.max(0, ...(await messages(id)).map((m) => m.seq));
async function send(as: Client, id: string, message: object, over: object = {}) {
  return as.call('POST', `/conversations/${id}/messages`, { id: randomUUID(), seenSeq: await lastSeq(id), message, ...over });
}
const sentTo = (id: string) => meta.messages.find((s) => s.body.biz_opaque_callback_data && s.body.text?.body?.includes(id));
const reaches = (conv: string, message: string, state: string) =>
  until(async () => (await messages(conv)).find((m) => m.id === message)?.status === state, `${message} -> ${state}`);
/** Mensaje único, enviado y aceptado por Meta. */
async function sent(as: Client, conv: string): Promise<{ id: string; sent: Sent }> {
  const mark = randomUUID();
  const res = await send(as, conv, { type: 'text', text: mark });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await until(async () => !!sentTo(mark), 'envío');
  await reaches(conv, res.body.id, 'sent');
  return { id: res.body.id, sent: sentTo(mark)! };
}

describe('recepción', () => {
  it('Meta comprueba la dirección y solo se aceptan avisos firmados', async () => {
    const check = (t: string) => fetch(`${url}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${t}&hub.challenge=123`);
    const good = await check('verificacion-de-prueba');
    expect([good.status, await good.text()]).toEqual([200, '123']);
    expect((await check('otro')).status).toBe(403);
    expect(await webhook(url, inbound(newCustomer()).value, { secret: 'falso' })).toBe(401);
    expect((await fetch(`${url}/api/webhooks/whatsapp`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(401);
  });

  it('3.2 · un mensaje sin teléfono se recibe, se muestra y se responde', async () => {
    const c = newCustomer('Sin teléfono', false);
    await receive(c, text('¿Tenéis tazas?'));
    const conv = await conversationOf(c);
    expect(conv.contact).toMatchObject({ name: 'Sin teléfono', phone: null });
    expect(conv.unreadCount).toBe(1);
    expect((await messages(conv.id))[0]!.body).toBe('¿Tenéis tazas?');
    const { sent: s } = await sent(ana, conv.id);
    expect(s.body.recipient).toBe(c.userId);
    expect(s.body).not.toHaveProperty('to');
  });

  it('3.3 · si la base falla, Meta recibe un error, reintenta y el mensaje aparece una vez', async () => {
    const c = newCustomer();
    const m = inbound(c, text('Una sola vez'));
    await admin.query('revoke insert on webhook_events from nexus_app');
    try {
      expect(await webhook(url, m.value)).toBe(500);
    } finally {
      await admin.query('grant insert on webhook_events to nexus_app');
    }
    expect(await webhook(url, m.value)).toBe(200);
    // Repeticiones: el aviso idéntico, y el mismo mensaje dentro de otro aviso.
    expect(await webhook(url, m.value)).toBe(200);
    expect(await webhook(url, { ...m.value, extra: 1 })).toBe(200);
    await processed();
    expect(await messages((await conversationOf(c)).id)).toHaveLength(1);
  });

  it('si el worker cae a mitad, el aviso se vuelve a procesar entero', async () => {
    const c = newCustomer();
    const m = inbound(c, text('Tras el corte'));
    const { rows } = await db.query(`insert into webhook_events (hash, body) values ($1, $2) returning id`, [
      randomUUID(),
      { entry: [{ changes: [{ field: 'messages', value: m.value }] }] },
    ]);
    const service = worker.get(InboundService);
    await Promise.all([service.process(rows[0].id), service.process(rows[0].id), service.process(rows[0].id)]);
    expect(await messages((await conversationOf(c)).id)).toHaveLength(1);
  });

  it('cada tipo de mensaje conserva su contenido', async () => {
    const c = newCustomer();
    await receive(c, { type: 'button', button: { text: 'Sí' } });
    await receive(c, { type: 'interactive', interactive: { list_reply: { title: 'Opción B' } } });
    await receive(c, { type: 'location', location: { latitude: 1, longitude: 2, name: 'Tienda' } });
    await receive(c, { type: 'contacts', contacts: [{ name: { formatted_name: 'Pepa' } }] });
    await receive(c, { type: 'order', order: { product_items: [{ product_retailer_id: 'sku-1', quantity: 2 }] } });
    await receive(c, { type: 'unsupported', errors: [{ code: 131051 }] });
    const got = await messages((await conversationOf(c)).id);
    expect(got.map((m) => m.type)).toEqual(['text', 'text', 'location', 'contacts', 'order', 'unsupported']);
    expect(got.map((m) => m.body)).toEqual(['Sí', 'Opción B', 'Tienda', null, null, null]);
    expect(got[4]!.payload).toMatchObject({ product_items: [{ quantity: 2 }] });
  });

  it('citas y reacciones se enlazan con su mensaje', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    const mine = await sent(ana, conv.id);
    await receive(c, text('A esto'), { context: { id: mine.sent.id } });
    await receive(c, { type: 'reaction', reaction: { message_id: mine.sent.id, emoji: '👍' } });
    const got = await messages(conv.id);
    expect(got).toHaveLength(3);
    expect(got[1]!.customerReaction).toBe('👍');
    expect(got[2]!.quoted).toMatchObject({ direction: 'out' });
    await receive(c, { type: 'reaction', reaction: { message_id: mine.sent.id, emoji: '' } });
    expect((await messages(conv.id))[1]!.customerReaction).toBeNull();
  });

  it('un aviso atrasado no abre la ventana ni crea borradores', async () => {
    const c = newCustomer();
    await receive(c, text('De hace dos días'), { timestamp: String(Math.floor(Date.now() / 1000) - 2 * 86400) });
    const conv = await conversationOf(c);
    expect(new Date(conv.windowClosesAt!).getTime()).toBeLessThan(Date.now());
    expect((await send(ana, conv.id, { type: 'text', text: 'Tarde' })).body.code).toBe('window_closed');
  });
});

describe('identidad del cliente', () => {
  it('cambiar de número conserva la conversación', async () => {
    const before = newCustomer('Marta');
    await receive(before);
    const conv = await conversationOf(before);
    const after = newCustomer('Marta');
    await receive(before, {
      type: 'system',
      system: { type: 'user_changed_number', body: 'Cambió', wa_id: after.phone, user_id: after.userId, previous_user_id: before.userId },
    });
    await receive(after, text('Soy yo'));
    expect((await conversationOf(after)).id).toBe(conv.id);
    expect((await sent(ana, conv.id)).sent.body.to).toBe(after.phone);
  });

  it('un teléfono que pasa a otra persona no arrastra el historial', async () => {
    const first = newCustomer('Primera');
    await receive(first, text('Mi dato privado'));
    const second = { ...newCustomer('Segunda'), phone: first.phone! };
    await receive(second, text('Hola, soy nueva'));
    const a = await conversationOf(first);
    const b = await conversationOf(second);
    expect(a.id).not.toBe(b.id);
    expect((await messages(b.id)).map((m) => m.body)).toEqual(['Hola, soy nueva']);
    expect(a.contact.phone).toBeNull();
  });

  it('une el chat abierto por teléfono con el que llegó sin él', async () => {
    const c = newCustomer('Unida');
    await receive({ name: c.name, userId: c.userId! }, text('Sin número'));
    const opened = await ana.call<Conversation>('POST', '/conversations', { phone: `+${c.phone}`, name: 'Cliente VIP' });
    expect(opened.status).toBe(201);
    await receive(c, text('Con número'));
    const conv = await conversationOf(c);
    expect(conv.id).toBe(opened.body.id);
    expect(conv.contact.name).toBe('Cliente VIP');
    expect((await messages(conv.id)).map((m) => m.body)).toEqual(['Sin número', 'Con número']);
    const all = (await owner.call<Conversation[]>('GET', `/conversations?q=${c.phone}`)).body;
    expect(all).toHaveLength(1);
  });
});

describe('estados', () => {
  it('3.4 · en cualquier orden, terminan en el valor correcto', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    const m = await sent(ana, conv.id);
    for (const s of ['read', 'sent', 'delivered', 'failed']) {
      await status(statusOf(m.sent, s, { pricing: { billable: true, category: 'service' } }));
      expect((await messages(conv.id)).at(-1)!.status).toBe('read');
    }
    const other = await sent(ana, conv.id);
    await status(statusOf(other.sent, 'failed', { errors: [{ code: 131026, error_data: { details: 'No tiene WhatsApp' } }] }));
    await status(statusOf(other.sent, 'sent'));
    expect((await messages(conv.id)).at(-1)).toMatchObject({ status: 'failed', error: 'No tiene WhatsApp' });
  });

  it('3.4 · un estado que llega antes que la respuesta del envío no se pierde', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    meta.behaviour = async (s) => {
      if (s.body.status) return true;
      expect(await webhook(url, statusOf(s, 'delivered'))).toBe(200);
      await processed();
      return true;
    };
    const res = await send(ana, conv.id, { type: 'text', text: 'Rápido' });
    await reaches(conv.id, res.body.id, 'delivered');
  });

  it('3.4 · dos transacciones a la vez no se pisan', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    for (let i = 0; i < 5; i++) {
      const m = await sent(ana, conv.id);
      await Promise.all(['read', 'delivered', 'sent'].map((s) => webhook(url, statusOf(m.sent, s))));
      await processed();
      expect((await messages(conv.id)).at(-1)!.status).toBe('read');
    }
  });
});

describe('adjuntos', () => {
  it('3.5 · HTML y SVG se descargan, nunca se muestran', async () => {
    const c = newCustomer();
    const script = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    meta.media.set('svg1', { mime: 'image/svg+xml', bytes: Buffer.from(script) });
    meta.media.set('html1', { mime: 'text/html', bytes: Buffer.from('<script>alert(1)</script>') });
    meta.media.set('foto1', { mime: 'image/jpeg', bytes: Buffer.from('0123456789') });
    await receive(c, { type: 'image', image: { id: 'svg1', mime_type: 'image/svg+xml' } });
    await receive(c, { type: 'document', document: { id: 'html1', mime_type: 'text/html', filename: 'factura "ñ".html' } });
    await receive(c, { type: 'image', image: { id: 'foto1', mime_type: 'image/jpeg', caption: 'Mira' } });
    const conv = await conversationOf(c);
    await until(async () => (await messages(conv.id)).every((m) => m.file?.state === 'ready'), 'descargas');
    const [svg, html, photo] = await messages(conv.id);
    const get = (id: string, as = owner, headers = {}) =>
      fetch(`${url}/api/files/${id}`, { headers: { cookie: `nexus_at=${as.cookies.get('nexus_at')}`, ...headers } });
    for (const m of [svg!, html!]) {
      const res = await get(m.file!.id);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/octet-stream');
      expect(res.headers.get('content-disposition')).toMatch(/^attachment/);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toContain('sandbox');
      await res.text();
    }
    const res = await get(photo!.file!.id, owner, { range: 'bytes=2-4' });
    expect([res.status, res.headers.get('content-type'), await res.text()]).toEqual([206, 'image/jpeg', '234']);

    // Los adjuntos siguen los permisos de su conversación.
    await owner.call('POST', `/conversations/${conv.id}/assign`, { from: null, to: ids['Luis'] });
    expect((await get(photo!.file!.id, ana)).status).toBe(404);
    expect((await get(photo!.file!.id, luis)).status).toBe(200);
    expect((await fetch(`${url}/api/files/${photo!.file!.id}`)).status).toBe(401);
  });

  it('una persona adjunta un archivo y sale con su nombre y su texto', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    const upload = (name: string, mime: string, body: string, as = ana) =>
      fetch(`${url}/api/files?${new URLSearchParams({ name, mime })}`, {
        method: 'POST',
        headers: { origin: ORIGIN, cookie: `nexus_at=${as.cookies.get('nexus_at')}`, 'content-type': 'application/octet-stream' },
        body,
      });
    const file = (await (await upload('precios.pdf', 'application/pdf', '%PDF-1.4 prueba')).json()) as FileInfo;
    expect((await send(luis, conv.id, { type: 'file', fileId: file.id })).status).toBe(400);
    const res = await send(ana, conv.id, { type: 'file', fileId: file.id, caption: 'Tarifas' });
    await reaches(conv.id, res.body.id, 'sent');
    expect(meta.uploads.at(-1)).toContain('%PDF-1.4 prueba');
    expect(meta.messages.at(-1)!.body).toMatchObject({ type: 'document', document: { id: 'subido-1', filename: 'precios.pdf', caption: 'Tarifas' } });
    expect((await upload('grande.jpg', 'image/jpeg', 'x'.repeat(5 * 1024 * 1024 + 1))).status).toBe(413);
  });
});

describe('envío', () => {
  it('cada tipo de mensaje llega a Meta con su forma', async () => {
    const c = newCustomer();
    const incoming = await receive(c);
    const conv = await conversationOf(c);
    const first = (await messages(conv.id))[0]!;
    const go = async (message: object) => {
      const before = meta.messages.length;
      const res = await send(ana, conv.id, message);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      await until(async () => meta.messages.length > before, 'envío');
      return meta.messages.at(-1)!.body;
    };
    expect(await go({ type: 'text', text: 'Respondo', replyTo: first.id })).toMatchObject({
      to: c.phone, type: 'text', text: { body: 'Respondo' }, context: { message_id: incoming.id },
    });
    expect(await go({ type: 'template', name: 'bienvenida', language: 'es', body: ['Ana', '42'] })).toMatchObject({
      template: { name: 'bienvenida', language: { code: 'es' }, components: [{ type: 'body', parameters: [{ text: 'Ana' }, { text: '42' }] }] },
    });
    expect((await messages(conv.id)).at(-1)!.body).toBe('Hola Ana, tu pedido 42 está listo.\nGracias');
    expect(await go({ type: 'location', latitude: 1.5, longitude: 2.5, name: 'Tienda' })).toMatchObject({ location: { latitude: 1.5, name: 'Tienda' } });
    expect(await go({ type: 'products', catalogId: '333', retailerIds: ['sku-1'] })).toMatchObject({
      interactive: { type: 'product', action: { product_retailer_id: 'sku-1' } },
    });
    expect(await go({ type: 'products', catalogId: '333', retailerIds: ['sku-1', 'sku-2'], text: 'Elige' })).toMatchObject({
      interactive: { type: 'product_list', body: { text: 'Elige' } },
    });
    expect(await go({ type: 'reaction', messageId: first.id, emoji: '❤️' })).toMatchObject({
      reaction: { message_id: incoming.id, emoji: '❤️' },
    });
    await until(async () => (await messages(conv.id))[0]!.ownReaction === '❤️', 'reacción');
    for (const bad of [
      { type: 'template', name: 'bienvenida', language: 'es', body: ['Ana'] },
      { type: 'template', name: 'rechazada', language: 'es' },
      { type: 'template', name: 'con_foto', language: 'es' },
      { type: 'products', catalogId: '333', retailerIds: ['no-existe'] },
      { type: 'text', text: 'x', replyTo: randomUUID() },
    ]) {
      expect((await send(ana, conv.id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('cada envío queda aprobado a nombre de quien lo escribió', async () => {
    const c = newCustomer();
    await receive(c);
    const m = await sent(ana, (await conversationOf(c)).id);
    const { rows } = await db.query(
      `select a.approved_by, e.external_id from approvals a join outbound_executions e on e.approval_id = a.id where a.proposal_id = $1`,
      [m.id],
    );
    expect(rows).toEqual([{ approved_by: ids['Ana'], external_id: m.sent.id }]);
  });

  it('repetir la petición no repite el mensaje', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    const body = { id: randomUUID(), seenSeq: await lastSeq(conv.id), message: { type: 'text', text: `doble ${randomUUID()}` } };
    const results = await Promise.all(Array.from({ length: 10 }, () => ana.call('POST', `/conversations/${conv.id}/messages`, body)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    await reaches(conv.id, body.id, 'sent');
    expect(meta.messages.filter((s) => s.body.text?.body === body.message.text)).toHaveLength(1);
  });

  it('3.7 · ni a un bloqueado ni con texto libre fuera de 24 h', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    const before = meta.messages.length;
    await ana.call('PATCH', `/contacts/${conv.contact.id}`, { isBlocked: true });
    expect((await send(ana, conv.id, { type: 'text', text: 'Hola' })).body.code).toBe('blocked');
    expect((await send(ana, conv.id, { type: 'template', name: 'bienvenida', language: 'es', body: ['a', 'b'] })).body.code).toBe('blocked');
    await ana.call('PATCH', `/contacts/${conv.contact.id}`, { isBlocked: false });

    await admin.query(`update conversations set last_inbound_at = now() - interval '24 hours' where id = $1`, [conv.id]);
    for (const message of [{ type: 'text', text: 'Hola' }, { type: 'location', latitude: 1, longitude: 1 }]) {
      expect((await send(ana, conv.id, message)).body.code).toBe('window_closed');
    }
    expect(meta.messages).toHaveLength(before);
    expect((await send(ana, conv.id, { type: 'template', name: 'bienvenida', language: 'es', body: ['a', 'b'] })).status).toBe(201);
    await until(async () => meta.messages.length === before + 1, 'plantilla');
  });

  it('3.7 · se vuelve a comprobar en el último momento, también en la base de datos', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    const q = await db.connect();
    try {
      // Aprobado con el contacto disponible; se bloquea antes de salir.
      await q.query('begin');
      const id = randomUUID();
      await q.query(
        `insert into action_proposals (id, kind, origin, summary, payload, state, created_by, expires_at)
         values ($1, 'whatsapp.mensaje', 'human', 's', $2, 'pending', $3, now() + interval '5 minutes')`,
        [id, { conversationId: conv.id, to: { phone: c.phone }, message: { type: 'text', text: 'No debe salir' } }, ids['Ana']],
      );
      const { rows } = await q.query(
        `insert into approvals (proposal_id, approved_hash, approved_by) select id, payload_hash, created_by from action_proposals where id = $1 returning id`,
        [id],
      );
      await q.query(`update action_proposals set state = 'approved' where id = $1`, [id]);
      await q.query('update contacts set is_blocked = true where id = $1', [conv.contact.id]);
      await q.query('commit');
      await expect(q.query('insert into outbound_executions (approval_id) values ($1)', [rows[0].id])).rejects.toThrow(/no disponible: blocked/);
      await worker.get(ExecutionService).run(id);
      expect((await messages(conv.id)).at(-1)).toMatchObject({ status: 'cancelled', error: 'El contacto está bloqueado' });
      expect(meta.messages.some((s) => s.body.text?.body === 'No debe salir')).toBe(false);
    } finally {
      q.release();
    }
  });

  it('3.8 · un corte tras enviar no provoca un segundo envío, y el aviso de estado lo aclara', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    meta.behaviour = (s, res) => {
      if (s.body.status) return true;
      res.destroy();
      return false;
    };
    const mark = `corte ${randomUUID()}`;
    const res = await send(ana, conv.id, { type: 'text', text: mark });
    await reaches(conv.id, res.body.id, 'unknown');
    meta.behaviour = undefined;
    for (let i = 0; i < 5; i++) await worker.get(ExecutionService).run(res.body.id);
    await db.query('update jobs_outbox set done_at = null, dispatched_at = null where ref_id = $1', [res.body.id]);
    await until(async () => !(await db.query('select 1 from jobs_outbox where ref_id = $1 and done_at is null', [res.body.id])).rowCount, 'relevo');
    const attempts = meta.messages.filter((s) => s.body.text?.body === mark);
    expect(attempts).toHaveLength(1);
    await status(statusOf(attempts[0]!, 'delivered'));
    expect((await messages(conv.id)).at(-1)).toMatchObject({ id: res.body.id, status: 'delivered', error: null });
  });

  it('un rechazo de WhatsApp se ve como fallido, con su motivo', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    meta.behaviour = (_s, res) => {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 131047, message: 'Re-engagement' } }));
      return false;
    };
    const res = await send(ana, conv.id, { type: 'text', text: 'x' });
    await reaches(conv.id, res.body.id, 'failed');
    expect((await messages(conv.id)).at(-1)!.error).toBe('Re-engagement (131047)');
  });
});

describe('trabajo en equipo', () => {
  it('3.9 · responsable visible, y cada asesor ve lo suyo y lo libre', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    const assign = (as: Client, from: string | null, to: string | null) => as.call('POST', `/conversations/${conv.id}/assign`, { from, to });
    const [a, b] = await Promise.all([assign(ana, null, ids['Ana']!), assign(luis, null, ids['Luis']!)]);
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    const [winner, name, loser] = a.status === 200 ? [ana, 'Ana', luis] : [luis, 'Luis', ana];
    expect((await conversationOf(c)).assignedTo).toMatchObject({ name });
    expect((await loser.call('GET', `/conversations/${conv.id}`)).status).toBe(404);
    expect((await loser.call('GET', `/conversations/${conv.id}/messages`)).status).toBe(404);
    expect((await send(loser, conv.id, { type: 'text', text: 'x' })).status).toBe(404);
    expect((await loser.call('PATCH', `/contacts/${conv.contact.id}`, { notes: 'x' })).status).toBe(404);
    expect((await loser.call<Conversation[]>('GET', '/conversations')).body.map((v) => v.id)).not.toContain(conv.id);
    expect((await loser.call('POST', '/conversations', { phone: c.phone })).body.message).toContain(name);
    expect((await winner.call<Conversation[]>('GET', '/conversations?mine=true')).body.map((v) => v.id)).toContain(conv.id);
    expect((await assign(owner, null, ids['Ana']!)).body.code).toBe('assigned');
    expect((await assign(winner, ids[name]!, null)).status).toBe(200);
  });

  it('3.9 · si otra persona acaba de responder, avisa antes de enviar', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    const seenSeq = await lastSeq(conv.id);
    const say = (as: Client, text: string, force = false) =>
      as.call('POST', `/conversations/${conv.id}/messages`, { id: randomUUID(), seenSeq, force, message: { type: 'text', text } });
    const both = await Promise.all([say(ana, 'uno'), say(luis, 'dos')]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const blocked = both.find((r) => r.status === 409)!;
    expect(blocked.body.code).toBe('collision');
    expect(blocked.body.message).toMatch(/^(Ana|Luis) acaba de responder/);
    expect((await say(blocked === both[0] ? ana : luis, 'aun así', true)).status).toBe(201);
  });

  it('la lectura solo se confirma cuando una persona abre la conversación', async () => {
    const c = newCustomer();
    const m = await receive(c);
    const conv = await conversationOf(c);
    const reads = () => meta.sent.filter((s) => s.body.status === 'read' && s.body.message_id === m.id);
    expect(reads()).toHaveLength(0);
    await ana.call('POST', `/conversations/${conv.id}/read`);
    await ana.call('POST', `/conversations/${conv.id}/read`);
    await until(async () => reads().length > 0, 'lectura');
    expect(reads()).toHaveLength(1);
    expect((await conversationOf(c)).unreadCount).toBe(0);
  });

  it('las pantallas abiertas se enteran al momento', async () => {
    const stop = new AbortController();
    const res = await fetch(`${url}/api/events`, { headers: { cookie: `nexus_at=${ana.cookies.get('nexus_at')}` }, signal: stop.signal });
    let seen = '';
    const reading = (async () => {
      for await (const chunk of res.body!) seen += Buffer.from(chunk).toString();
    })().catch(() => {});
    await until(async () => seen.includes('data:'), 'conexión');
    const c = newCustomer();
    await receive(c, text('contenido reservado'));
    const conv = await conversationOf(c);
    await until(async () => seen.includes(conv.id), 'aviso');
    expect(seen).not.toContain('reservado');
    stop.abort();
    await reading;
  });
});

describe('reglas', () => {
  const rule = (over: object) => ({ name: 'Regla', kind: 'keyword', keyword: 'precio', replyText: 'Estos son los precios', ...over });
  afterEach(() => db.query('delete from draft_rules'));
  const drafts = async (id: string, as = ana) => (await as.call<Proposal[]>('GET', `/conversations/${id}/drafts`)).body;

  it('3.6 · una regla deja un borrador y no sale nada hasta aprobarlo', async () => {
    expect((await owner.call('POST', '/rules', rule({}))).status).toBe(201);
    expect((await owner.call('POST', '/rules', rule({ name: 'Bienvenida', kind: 'welcome', keyword: null, replyText: 'Bienvenida' }))).status).toBe(201);
    const c = newCustomer();
    const before = meta.sent.length;
    await receive(c, text('¿Qué PRECIO tiene?'));
    const conv = await conversationOf(c);
    const [draft, ...more] = await drafts(conv.id);
    expect(more).toHaveLength(0);
    expect(draft).toMatchObject({ origin: 'rule', state: 'pending', payload: { message: { text: 'Estos son los precios' } } });
    expect(conv.pendingDrafts).toBe(1);
    await new Promise((r) => setTimeout(r, 2500));
    expect(meta.sent).toHaveLength(before);
    expect(await messages(conv.id)).toHaveLength(1);

    // En descanso no se repite: la segunda vez entra la siguiente regla que toque, y la bienvenida ya pasó.
    await receive(c, text('precio?'));
    expect(await drafts(conv.id)).toHaveLength(1);

    expect((await ana.call('POST', `/proposals/${draft!.id}/approve`, { payloadHash: draft!.payloadHash })).status).toBe(200);
    await until(async () => (await messages(conv.id)).at(-1)!.status === 'sent', 'aprobado');
    expect(meta.messages.at(-1)!.body.text.body).toBe('Estos son los precios');
    expect((await messages(conv.id)).at(-1)!.authorName).toBe('Ana');
  });

  it('un asesor no aprueba borradores de conversaciones ajenas ni con la ventana cerrada', async () => {
    await owner.call('POST', '/rules', rule({}));
    const c = newCustomer();
    await receive(c, text('precio'));
    const conv = await conversationOf(c);
    const [draft] = await drafts(conv.id);
    const approve = (as: Client) => as.call('POST', `/proposals/${draft!.id}/approve`, { payloadHash: draft!.payloadHash });
    await owner.call('POST', `/conversations/${conv.id}/assign`, { from: null, to: ids['Luis'] });
    expect((await approve(ana)).status).toBe(404);
    expect((await ana.call<Proposal[]>('GET', '/proposals')).body.map((p) => p.id)).not.toContain(draft!.id);
    expect((await luis.call<Proposal[]>('GET', '/proposals')).body.map((p) => p.id)).toContain(draft!.id);
    await admin.query(`update conversations set last_inbound_at = now() - interval '25 hours' where id = $1`, [conv.id]);
    expect((await approve(luis)).body.code).toBe('window_closed');
  });

  it('horario, coincidencia y orden', () => {
    const night = { activeFrom: 20 * 60, activeTo: 9 * 60 };
    expect([21 * 60, 0, 9 * 60 - 1, 9 * 60, 12 * 60].map((m) => withinSchedule(night, m))).toEqual([true, true, true, false, false]);
    expect(minutesOfDay(new Date('2026-07-01T22:30:00Z'), 'Europe/Madrid')).toBe(30);
    expect(keywordMatches({ keyword: 'Hola', matchType: 'equals' }, ' hola ')).toBe(true);
    expect(keywordMatches({ keyword: 'hola', matchType: 'equals' }, 'hola a todos')).toBe(false);
    expect(keywordMatches({ keyword: 'hola', matchType: 'starts_with' }, 'hola a todos')).toBe(true);
    expect(keywordMatches({ keyword: 'hola', matchType: 'contains' }, null)).toBe(false);
  });
});

describe('organización', () => {
  it('buscar, filtrar, etiquetar, fijar, archivar y anotar', async () => {
    const c = newCustomer('Búsqueda');
    await receive(c, text('necesito 100% algodón'));
    const conv = await conversationOf(c);
    const list = async (query: string) => (await ana.call<Conversation[]>('GET', `/conversations?${query}`)).body.map((v) => v.id);
    expect(await list(`q=${encodeURIComponent('100% algod')}`)).toEqual([conv.id]);
    expect(await list('q=100_algod')).toEqual([]);
    expect(await list('unread=true')).toContain(conv.id);

    const label = (await owner.call('POST', '/labels', { name: `Mayorista ${Date.now()}`, color: '#112233' })).body;
    expect((await owner.call('POST', '/labels', { name: label.name, color: '#112233' })).status).toBe(409);
    const contact = await ana.call('PUT', `/contacts/${conv.contact.id}/labels`, { labelIds: [label.id] });
    expect(contact.body.labels).toEqual([label]);
    expect(await list(`labelId=${label.id}`)).toEqual([conv.id]);
    expect((await ana.call('PATCH', `/contacts/${conv.contact.id}`, { name: 'Tienda Sol', notes: 'Paga a 30 días' })).body).toMatchObject({
      name: 'Tienda Sol', notes: 'Paga a 30 días', profileName: 'Búsqueda',
    });
    expect((await ana.call('PATCH', `/contacts/${conv.contact.id}`, { name: '' })).body.name).toBe('Búsqueda');

    await ana.call('PATCH', `/conversations/${conv.id}`, { isPinned: true });
    expect((await list(''))[0]).toBe(conv.id);
    await ana.call('PATCH', `/conversations/${conv.id}`, { isArchived: true, isPinned: false });
    expect(await list('')).not.toContain(conv.id);
    expect(await list('archived=true')).toContain(conv.id);
    await receive(c, text('otra vez'));
    expect(await list('')).toContain(conv.id);
    expect((await owner.call('GET', '/conversations/stats')).body).toMatchObject({ openWindows: expect.any(Number), failedJobs: 0 });
    expect((await owner.call('DELETE', `/labels/${label.id}`)).status).toBe(200);
  });

  it('los mensajes antiguos se cargan por páginas', async () => {
    const c = newCustomer();
    await receive(c);
    const conv = await conversationOf(c);
    await db.query(
      `insert into messages (conversation_id, external_id, direction, type, body, status, sent_at)
       select $1, gen_random_uuid()::text, 'in', 'text', n::text, 'received', now() - make_interval(mins => n) from generate_series(1, 70) n`,
      [conv.id],
    );
    const last = await messages(conv.id);
    expect(last).toHaveLength(50);
    const older = (await ana.call<Message[]>('GET', `/conversations/${conv.id}/messages?before=${last[0]!.id}`)).body;
    expect(older).toHaveLength(21);
    expect(older[0]!.body).toBe('70');
  });

  it('la aplicación no puede borrar conversaciones, mensajes ni contactos', async () => {
    for (const table of ['messages', 'conversations', 'contacts', 'files', 'webhook_events', 'message_status_events']) {
      await expect(db.query(`delete from ${table}`)).rejects.toThrow(/permission denied/);
    }
  });
});

describe('configuración', () => {
  it('la credencial no puede salir hacia un destino que no sea Meta ni estar en la API', () => {
    const env = { WHATSAPP_ACCESS_TOKEN: 'x'.repeat(30), WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_BUSINESS_ACCOUNT_ID: '2' };
    const page = { FACEBOOK_PAGE_ACCESS_TOKEN: 'y'.repeat(30), FACEBOOK_PAGE_ID: '4' };
    expect(loadMetaConfig({})).toMatchObject({ whatsapp: null, page: null });
    expect(loadMetaConfig(page)).toMatchObject({ whatsapp: null, page: { id: '4' } });
    expect(loadMetaConfig(env).graphUrl).toBe('https://graph.facebook.com');
    expect(() => loadMetaConfig({ ...env, NODE_ENV: 'production', META_GRAPH_URL: 'http://otro' })).toThrow();
    expect(() => loadMetaConfig({ ...env, META_GRAPH_URL: 'http://otro' })).toThrow();
    expect(() => loadWebhookConfig({ ...env, NODE_ENV: 'production' })).toThrow(/solo debe estar en el worker/);
    expect(() => loadWebhookConfig({ ...page, NODE_ENV: 'production' })).toThrow(/solo debe estar en el worker/);
    expect(() => loadWebhookConfig({ META_APP_SECRET: 'x' })).toThrow();
    expect(() => loadMetaConfig({ ...env, NODE_ENV: 'production' })).toThrow(/ENTORNO/);
    expect(loadMetaConfig({ ...env, NODE_ENV: 'production', ENTORNO: 'produccion' }).onlyTo).toBeNull();
  });

  it('fuera de producción, con credenciales reales, no se puede escribir a un cliente, publicar ni gastar', async () => {
    const env = {
      NODE_ENV: 'production', ENTORNO: 'pruebas', DESTINOS_DE_PRUEBA: '+34 600 000 001, psid-9',
      WHATSAPP_ACCESS_TOKEN: 'x'.repeat(30), WHATSAPP_PHONE_NUMBER_ID: '111', WHATSAPP_BUSINESS_ACCOUNT_ID: '222',
      FACEBOOK_PAGE_ACCESS_TOKEN: 'y'.repeat(30), FACEBOOK_PAGE_ID: '444', META_ADS_ACCESS_TOKEN: 'z'.repeat(30), META_AD_ACCOUNT_ID: '555',
    };
    const config = loadMetaConfig(env);
    expect(config.graphUrl).toBe('https://graph.facebook.com');
    // La misma decisión, mirando adónde llega sin salir de este equipo.
    const writer = new GraphWriter({ ...config, graphUrl: 'http://127.0.0.1:4555' });
    const refused = /no es el de producción/;
    await expect(writer.send('whatsapp', '111/messages', { to: '34699999999', text: {} })).rejects.toThrow(refused);
    await expect(writer.send('page', '444/messages', { recipient: { id: 'psid-1' }, message: {} })).rejects.toThrow(refused);
    await expect(writer.send('page', '444/feed', { message: 'Hola' })).rejects.toThrow(refused);
    await expect(writer.send('page', 'post-1')).rejects.toThrow(refused);
    await expect(writer.send('ads', 'act_555/campaigns', { name: 'x' })).rejects.toThrow(refused);
    await expect(writer.send('whatsapp', '111/messages', { to: '34600000001', text: {} })).resolves.toBeTruthy();
    await expect(writer.send('page', '444/messages', { recipient: { id: 'psid-9' }, message: {} })).resolves.toBeTruthy();
  });
});

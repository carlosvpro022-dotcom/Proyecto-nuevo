// Fase 4 de punta a punta: Messenger, contactos de dos canales y página. Meta, simulada.
import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Contact, Conversation, FacebookPage, Message, Proposal } from '@nexus/contracts';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ExecutionService } from '../src/modules/approvals/execution.service.js';
import { PageSync } from '../src/modules/page/page.sync.js';
import { WorkerModule } from '../src/worker.module.js';
import { FakeMeta, inbound, newCustomer, pageWebhook, text, webhook } from './meta.js';
import { appPool, Client, createPerson, ORIGIN, startApi, token, until } from './support.js';

const db = appPool();
const meta = new FakeMeta();
const redis = new Redis(process.env['REDIS_URL']!);
let admin: pg.Client;
let app: NestExpressApplication;
let url: string;
let worker: INestApplicationContext;
let owner: Client;
let marta: Client;
let ana: Client;
let luis: Client;
const ids: Record<string, string> = {};

beforeAll(async () => {
  await redis.flushdb();
  await meta.start();
  admin = new pg.Client({ connectionString: process.env['MIGRATION_DATABASE_URL'], options: '-c search_path=nexus' });
  await admin.connect();
  ({ app, url } = await startApi());
  const as = async (key: string, role: 'propietario' | 'marketing' | 'asesor') => {
    const p = await createPerson(db, role);
    ids[key] = p.id;
    return new Client(url, await token(p));
  };
  owner = await as('owner', 'propietario');
  marta = await as('marta', 'marketing');
  ana = await as('ana', 'asesor');
  luis = await as('luis', 'asesor');
  const module = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
  module.useLogger(false);
  worker = await module.init();
  await until(async () => !!(await page()).connection?.connected, 'página');
});
beforeEach(async () => {
  meta.onPage = undefined;
  await db.query('update system_flags set messenger_human_agent = false');
});
afterAll(async () => {
  await worker.close();
  await app.close();
  await meta.stop();
  redis.disconnect();
  await admin.end();
  await db.end();
});

const page = async (as = owner) => (await as.call<FacebookPage>('GET', '/page')).body;
const processed = () =>
  until(async () => !(await db.query('select 1 from webhook_events where processed_at is null')).rowCount, 'avisos procesados');
async function notify(entry: Parameters<typeof pageWebhook>[1], pageId?: string) {
  expect(await pageWebhook(url, entry, pageId)).toBe(200);
  await processed();
}
const newPsid = () => `psid-${randomUUID()}`;
async function says(psid: string, message: object, over: object = {}) {
  const mid = `mid.in.${randomUUID()}`;
  await notify({ messaging: [{ sender: { id: psid }, recipient: { id: '444' }, timestamp: Date.now(), message: { mid, ...message }, ...over }] });
  return mid;
}
async function find(value: string, channel = 'messenger'): Promise<Conversation> {
  const { rows } = await db.query(
    `select v.id from conversations v join contact_identities i on i.contact_id = v.contact_id where i.value = $1 and v.channel = $2`,
    [value, channel],
  );
  return (await owner.call<Conversation>('GET', `/conversations/${rows[0]?.id}`)).body;
}
async function newChat(message: object = { text: 'Hola' }) {
  const psid = newPsid();
  await says(psid, message);
  return { psid, conv: await find(psid) };
}
const messages = async (id: string) => (await owner.call<Message[]>('GET', `/conversations/${id}/messages`)).body;
async function send(as: Client, id: string, message: object, over: object = {}) {
  const seenSeq = Math.max(0, ...(await messages(id)).map((m) => m.seq));
  return as.call('POST', `/conversations/${id}/messages`, { id: randomUUID(), seenSeq, message, ...over });
}
const reaches = (conv: string, message: string, state: string) =>
  until(async () => (await messages(conv)).find((m) => m.id === message)?.status === state, `${message} -> ${state}`);
const callWith = (mark: string) => meta.page.find((c) => JSON.stringify(c.body)?.includes(mark));
async function sent(conv: string, as = ana) {
  const mark = randomUUID();
  const res = await send(as, conv, { type: 'text', text: mark });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await reaches(conv, res.body.id, 'sent');
  return { id: res.body.id as string, call: callWith(mark)! };
}
const age = (id: string, hours: number) =>
  admin.query(`update conversations set last_inbound_at = now() - make_interval(hours => $2) where id = $1`, [id, hours]);
async function upload(as: Client, name: string, mime: string, bytes: Buffer) {
  const res = await fetch(`${url}/api/files?${new URLSearchParams({ name, mime })}`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie: [...as.cookies].map(([k, v]) => `${k}=${v}`).join('; '), 'content-type': 'application/octet-stream' },
    body: new Uint8Array(bytes),
  });
  return ((await res.json()) as { id: string }).id;
}

describe('Messenger', () => {
  it('4.1 · comparte bandeja con WhatsApp, con el canal a la vista', async () => {
    const wa = newCustomer('De WhatsApp');
    expect(await webhook(url, inbound(wa, text('Hola')).value)).toBe(200);
    const { conv } = await newChat({ text: '¿Abren hoy?' });
    const list = (await ana.call<Conversation[]>('GET', '/conversations')).body;
    const waConv = await find(wa.userId!, 'whatsapp');
    expect(list.find((c) => c.id === conv.id)?.channel).toBe('messenger');
    expect(list.find((c) => c.id === waConv.id)?.channel).toBe('whatsapp');
    const only = (await ana.call<Conversation[]>('GET', '/conversations?channel=messenger')).body;
    expect(new Set(only.map((c) => c.channel))).toEqual(new Set(['messenger']));
    // El nombre no viene en el aviso: se pide a Meta.
    await until(async () => (await find(await psidOf(conv.id))).contact.name === 'Marta Ríos', 'nombre');
  });

  it('una respuesta sale por Messenger, con su cita, y su estado avanza', async () => {
    const { psid, conv } = await newChat();
    const quoted = (await messages(conv.id))[0]!;
    const mark = randomUUID();
    const res = await send(ana, conv.id, { type: 'text', text: mark, replyTo: quoted.id });
    await reaches(conv.id, res.body.id, 'sent');
    const { rows } = await db.query('select external_id from messages where id = $1', [quoted.id]);
    expect(callWith(mark)).toMatchObject({
      path: '/444/messages',
      body: { recipient: { id: psid }, messaging_type: 'RESPONSE', reply_to: { mid: rows[0].external_id }, message: { text: mark } },
    });
    const event = (kind: string) => ({ messaging: [{ sender: { id: psid }, recipient: { id: '444' }, [kind]: { watermark: Date.now() } }] });
    await notify(event('delivery'));
    await reaches(conv.id, res.body.id, 'delivered');
    await notify(event('read'));
    await reaches(conv.id, res.body.id, 'read');
    // Lo que sale después no está leído todavía.
    await new Promise((r) => setTimeout(r, 20));
    const later = await sent(conv.id);
    expect((await messages(conv.id)).find((m) => m.id === later.id)?.status).toBe('sent');
  });

  it('adjuntos, enlaces, botones y reacciones conservan su contenido', async () => {
    const psid = newPsid();
    meta.media.set('fb-foto', { mime: 'image/png', bytes: Buffer.from('png') });
    const mid = await says(psid, {
      text: 'Mira',
      attachments: [
        { type: 'image', payload: { url: 'http://127.0.0.1:4555/descarga/fb-foto' } },
        { type: 'file', payload: { url: 'http://malo.example/robo.pdf' } },
      ],
    });
    await says(psid, { attachments: [{ type: 'fallback', payload: { title: 'Una web', url: 'https://ejemplo.com' } }] });
    await notify({ messaging: [{ sender: { id: psid }, recipient: { id: '444' }, timestamp: Date.now(), postback: { mid: `mid.${randomUUID()}`, title: 'Empezar' } }] });
    const conv = await find(psid);
    await until(async () => (await messages(conv.id)).some((m) => m.file?.state === 'ready'), 'descarga');
    const all = await messages(conv.id);
    expect(all.map((m) => [m.type, m.body])).toEqual([
      ['text', 'Mira'], ['image', null], ['document', null], ['text', 'Una web\nhttps://ejemplo.com'], ['text', 'Empezar'],
    ]);
    expect(all[1]!.file).toMatchObject({ state: 'ready', mime: 'image/png' });
    // Una dirección que no es de Meta no se visita.
    await until(async () => (await messages(conv.id))[2]!.file?.state !== 'ready', 'dirección ajena');
    await notify({ messaging: [{ sender: { id: psid }, recipient: { id: '444' }, reaction: { mid, action: 'react', emoji: '❤' } }] });
    expect((await messages(conv.id))[0]!.customerReaction).toBe('❤');
    await notify({ messaging: [{ sender: { id: psid }, recipient: { id: '444' }, reaction: { mid, action: 'unreact' } }] });
    expect((await messages(conv.id))[0]!.customerReaction).toBeNull();
  });

  it('archivo, reacción y lectura llegan con la forma de Messenger; lo que no admite, no', async () => {
    const { psid, conv } = await newChat();
    const fileId = await upload(ana, 'tarifa.pdf', 'application/pdf', Buffer.from('%PDF tarifa'));
    const res = await send(ana, conv.id, { type: 'file', fileId });
    await reaches(conv.id, res.body.id, 'sent');
    const uploaded = meta.page.filter((c) => c.path === '/444/message_attachments').at(-1)!;
    expect(uploaded.body).toContain('tarifa.pdf');
    expect(uploaded.body).toContain('"type":"file"');
    expect(callWith('adjunto-1')!.body.message.attachment).toEqual({ type: 'file', payload: { attachment_id: 'adjunto-1' } });

    const target = (await messages(conv.id))[0]!;
    await send(ana, conv.id, { type: 'reaction', messageId: target.id, emoji: '👍' });
    await until(async () => (await messages(conv.id))[0]!.ownReaction === '👍', 'reacción');
    expect((await ana.call('POST', `/conversations/${conv.id}/read`)).status).toBe(200);
    const to = (action: string) => meta.page.some((c) => c.body?.recipient?.id === psid && c.body.sender_action === action);
    await until(async () => to('react') && to('mark_seen'), 'acciones');

    for (const message of [
      { type: 'text', text: 'x'.repeat(2001) },
      { type: 'file', fileId, caption: 'Con texto' },
      { type: 'location', latitude: 1, longitude: 1 },
      { type: 'template', name: 'bienvenida', language: 'es', body: ['a', 'b'] },
    ]) {
      expect((await send(ana, conv.id, message)).status).toBe(400);
    }
  });

  it('4.2 · cada canal tiene su ventana, y los 7 días solo aparecen si Meta los concedió', async () => {
    const { psid, conv } = await newChat();
    const wa = newCustomer();
    await webhook(url, inbound(wa, text('Hola')).value);
    await processed();
    const waConv = await find(wa.userId!, 'whatsapp');
    await age(conv.id, 30);
    // La de WhatsApp sigue abierta aunque la de Messenger se cerrara.
    expect(new Date((await find(wa.userId!, 'whatsapp')).windowClosesAt!).getTime()).toBeGreaterThan(Date.now());
    expect(await find(psid)).toMatchObject({ extendedUntil: null });
    expect((await send(ana, conv.id, { type: 'text', text: 'Tarde' })).body).toMatchObject({ code: 'window_closed' });

    expect((await marta.call('PUT', '/settings/messenger', { humanAgent: true })).status).toBe(403);
    expect((await owner.call('PUT', '/settings/messenger', { humanAgent: true })).status).toBe(200);
    expect(new Date((await find(psid)).extendedUntil!).getTime()).toBeGreaterThan(Date.now());
    const { call } = await sent(conv.id);
    expect(call.body).toMatchObject({ messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' });
    await age(conv.id, 24 * 7 + 1);
    expect((await send(ana, conv.id, { type: 'text', text: 'Muy tarde' })).status).toBe(409);
    // El permiso es de Messenger: WhatsApp no gana ni un minuto.
    await age(waConv.id, 25);
    expect((await find(wa.userId!, 'whatsapp')).extendedUntil).toBeNull();
    expect((await send(ana, waConv.id, { type: 'text', text: 'Tarde' })).body).toMatchObject({ code: 'window_closed' });
  });

  it('4.2 · el borrador de una regla no usa el margen de 7 días, ni saltándose la aplicación', async () => {
    await db.query('update system_flags set messenger_human_agent = true');
    const { psid, conv } = await newChat();
    const { rows } = await db.query(
      `insert into action_proposals (kind, origin, summary, payload, state, expires_at)
       values ('messenger.mensaje', 'rule', 'Regla', $1, 'pending', now() + interval '1 day') returning id, payload_hash`,
      [{ conversationId: conv.id, to: { userId: psid }, message: { type: 'text', text: 'Automático' } }],
    );
    await age(conv.id, 30);
    expect((await owner.call('POST', `/proposals/${rows[0].id}/approve`, { payloadHash: rows[0].payload_hash })).status).toBe(409);
    const approval = await db.query(`insert into approvals (proposal_id, approved_hash, approved_by) values ($1, $2, $3) returning id`, [
      rows[0].id, rows[0].payload_hash, ids['owner'],
    ]);
    await db.query(`update action_proposals set state = 'approved' where id = $1`, [rows[0].id]);
    await expect(db.query('insert into outbound_executions (approval_id) values ($1)', [approval.rows[0].id])).rejects.toThrow(/window_messenger/);
  });

  it('lo escrito desde Facebook aparece sin duplicar lo enviado desde aquí', async () => {
    const { psid, conv } = await newChat();
    const echo = (mid: string, message: object) => ({
      messaging: [{ sender: { id: '444' }, recipient: { id: psid }, timestamp: Date.now(), message: { mid, is_echo: true, ...message } }],
    });
    const { id, call } = await sent(conv.id);
    await notify(echo(`mid.${call.id}`, { text: call.body.message.text, metadata: call.body.message.metadata }));
    expect((await messages(conv.id)).filter((m) => m.direction === 'out')).toHaveLength(1);
    await notify(echo(`mid.${randomUUID()}`, { text: 'Desde el móvil' }));
    const last = (await messages(conv.id)).at(-1)!;
    expect(last).toMatchObject({ body: 'Desde el móvil', direction: 'out', isExternal: true, proposalId: null, status: 'sent' });
    expect((await send(ana, conv.id, { type: 'text', text: 'También yo' }, { seenSeq: last.seq - 1 })).body).toMatchObject({ code: 'collision' });
    expect((await messages(conv.id)).find((m) => m.id === id)?.isExternal).toBe(false);
  });

  it('un corte tras enviar queda en duda y el eco lo aclara, sin repetir', async () => {
    const { psid, conv } = await newChat();
    const mark = randomUUID();
    meta.onPage = (_c, res) => (res.destroy(), false);
    const res = await send(ana, conv.id, { type: 'text', text: mark });
    await reaches(conv.id, res.body.id, 'unknown');
    const call = callWith(mark)!;
    await notify({
      messaging: [{ sender: { id: '444' }, recipient: { id: psid }, timestamp: Date.now(), message: { mid: `mid.${call.id}`, is_echo: true, text: mark, metadata: call.body.message.metadata } }],
    });
    await reaches(conv.id, res.body.id, 'sent');
    expect(meta.page.filter((c) => c.body?.message?.text === mark)).toHaveLength(1);
  });

  it('un rechazo de Meta se ve con su motivo, y los avisos de otra página se ignoran', async () => {
    const { conv } = await newChat();
    meta.onPage = (_c, res) => (res.writeHead(400).end(JSON.stringify({ error: { message: 'Persona no disponible', code: 551 } })), false);
    const res = await send(ana, conv.id, { type: 'text', text: 'Hola' });
    await reaches(conv.id, res.body.id, 'failed');
    expect((await messages(conv.id)).at(-1)!.error).toBe('Persona no disponible (551)');
    const psid = newPsid();
    await notify({ messaging: [{ sender: { id: psid }, recipient: { id: '999' }, message: { mid: 'x', text: 'Hola' } }] }, '999');
    expect((await db.query('select 1 from contact_identities where value = $1', [psid])).rowCount).toBe(0);
  });
});

const psidOf = async (conv: string) =>
  (await db.query(`select i.value from contact_identities i join conversations c using (contact_id) where c.id = $1 and i.channel = 'messenger'`, [conv]))
    .rows[0].value as string;

describe('contacto de dos canales', () => {
  async function pair() {
    const wa = newCustomer('Marta WhatsApp');
    await webhook(url, inbound(wa, text('Por WhatsApp')).value);
    await processed();
    const { psid } = await newChat({ text: 'Por Messenger' });
    // El nombre se pregunta a Meta aparte: sin esperarlo, podría cambiar la ficha a mitad de la prueba.
    await until(async () => (await find(psid)).contact.profileName === 'Marta Ríos', 'nombre de Messenger');
    return { wa, psid, w: await find(wa.userId!, 'whatsapp'), m: await find(psid) };
  }
  const merge = (as: Client, into: string, from: string) => as.call<Contact>('POST', `/contacts/${into}/merge`, { from });
  const labels = async () => (await owner.call<Array<{ id: string }>>('GET', '/labels')).body.map((l) => l.id);

  it('4.3 · unir conserva todo y separar lo deja como estaba', async () => {
    const { wa, psid, w, m } = await pair();
    const [l1, l2, l3] = await labels();
    await owner.call('PATCH', `/contacts/${w.contact.id}`, { notes: 'Nota de WhatsApp' });
    await owner.call('PUT', `/contacts/${w.contact.id}/labels`, { labelIds: [l1, l2] });
    await owner.call('PATCH', `/contacts/${m.contact.id}`, { name: 'Marta R.', notes: 'Nota de Messenger' });
    await owner.call('PUT', `/contacts/${m.contact.id}/labels`, { labelIds: [l2, l3] });
    const before = { w: await find(wa.userId!, 'whatsapp'), m: await find(psid) };

    const merged = await merge(ana, w.contact.id, m.contact.id);
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect(merged.body.conversations.map((c) => c.channel).sort()).toEqual(['messenger', 'whatsapp']);
    expect(merged.body).toMatchObject({ name: 'Marta R.', notes: 'Nota de WhatsApp\nNota de Messenger', phone: wa.phone });
    expect(merged.body.labels.map((l) => l.id).sort()).toEqual([l1, l2, l3].sort());
    expect((await messages(w.id))[0]!.body).toBe('Por WhatsApp');
    expect((await messages(m.id))[0]!.body).toBe('Por Messenger');

    // Unida, sigue recibiendo y respondiendo por cada canal.
    await says(psid, { text: 'Sigo aquí' });
    expect((await find(psid)).contact.id).toBe(w.contact.id);
    expect((await sent(m.id)).call.body.recipient.id).toBe(psid);

    expect((await ana.call('POST', `/contacts/${w.contact.id}/unmerge`)).status).toBe(200);
    const after = { w: await find(wa.userId!, 'whatsapp'), m: await find(psid) };
    expect(after.w.contact).toEqual(before.w.contact);
    expect(after.m.contact).toEqual(before.m.contact);
    expect((await messages(m.id)).map((x) => x.body)).toContain('Sigo aquí');
    expect((await ana.call('POST', `/contacts/${w.contact.id}/unmerge`)).status).toBe(404);
    // Y se puede volver a unir, también al revés.
    expect((await merge(ana, m.contact.id, w.contact.id)).status).toBe(200);
    const { rows } = await db.query(`select action from audit_log where entity = 'contact' and entity_id = any($1) and action in ('contacto.unido', 'contacto.separado')`, [
      [w.contact.id, m.contact.id],
    ]);
    expect(rows).toHaveLength(3);
  });

  it('4.3 · al separar se respeta lo que alguien cambió después de unir', async () => {
    const { wa, psid, w, m } = await pair();
    await merge(owner, w.contact.id, m.contact.id);
    await owner.call('PATCH', `/contacts/${w.contact.id}`, { name: 'Nombre nuevo', isBlocked: true });
    await owner.call('POST', `/contacts/${w.contact.id}/unmerge`);
    expect((await find(wa.userId!, 'whatsapp')).contact).toMatchObject({ customName: 'Nombre nuevo', isBlocked: true });
    expect((await find(psid)).contact.isBlocked).toBe(true);
  });

  it('4.3 · una unión sobrevive a que WhatsApp descubra que dos fichas son la misma', async () => {
    const phone = newCustomer('Solo teléfono').phone!;
    const byPhone = (await owner.call<Conversation>('POST', '/conversations', { phone: `+${phone}` })).body;
    const anon = newCustomer('Anónima', false);
    await webhook(url, inbound(anon, text('Hola')).value);
    await processed();
    const { psid, conv } = await newChat();
    const a = await find(anon.userId!, 'whatsapp');
    await merge(owner, a.contact.id, conv.contact.id);
    // Un estado de envío revela que el teléfono y el identificador son de la misma persona.
    await webhook(url, inbound({ ...anon, phone }, text('Con teléfono')).value);
    await processed();
    const all = await find(psid);
    expect(all.contact.id).toBe(byPhone.contact.id);
    expect(all.contact.conversations).toHaveLength(2);
    expect((await owner.call('POST', `/contacts/${byPhone.contact.id}/unmerge`)).status).toBe(200);
    expect((await find(psid)).contact.conversations).toHaveLength(1);
    expect((await messages((await find(anon.userId!, 'whatsapp')).id)).map((x) => x.body)).toEqual(['Hola', 'Con teléfono']);
  });

  it('no une dos fichas del mismo canal ni las que lleva otra persona', async () => {
    const one = await pair();
    const two = await pair();
    expect((await merge(owner, one.w.contact.id, two.w.contact.id)).status).toBe(409);
    expect((await merge(owner, one.w.contact.id, one.w.contact.id)).status).toBe(400);
    await merge(owner, one.w.contact.id, one.m.contact.id);
    await owner.call('POST', `/conversations/${one.m.id}/assign`, { from: null, to: ids['luis'] });
    // Ana ve la ficha por WhatsApp, pero no la conversación de Luis, ni puede separarlas.
    const seen = (await ana.call<Contact[]>('GET', '/contacts')).body.find((c) => c.id === one.w.contact.id)!;
    expect(seen.conversations).toEqual([{ id: one.w.id, channel: 'whatsapp' }]);
    expect((await ana.call('GET', `/conversations/${one.m.id}`)).status).toBe(404);
    expect((await ana.call('POST', `/contacts/${one.w.contact.id}/unmerge`)).status).toBe(403);
    expect((await luis.call('POST', `/contacts/${one.w.contact.id}/unmerge`)).status).toBe(200);
  });
});

describe('página de Facebook', () => {
  const propose = (as: Client, body: object) => as.call('POST', '/page/actions', body);
  const proposal = async (id: string) => (await owner.call<Proposal>('GET', `/proposals/${id}`)).body;
  const approve = async (as: Client, id: string) => as.call('POST', `/proposals/${id}/approve`, { payloadHash: (await proposal(id)).payloadHash });
  const ends = (id: string, state: string) => until(async () => (await proposal(id)).state === state, `propuesta -> ${state}`);
  async function published(message = randomUUID()) {
    const { body } = await propose(marta, { action: 'publicar', message });
    await approve(marta, body.id);
    await ends(body.id, 'executed');
    return (await page()).posts.find((p) => p.message === message)!;
  }
  const externalPost = async (id: string) => (await db.query('select external_id from page_posts where id = $1', [id])).rows[0].external_id as string;
  async function commented(postId: string, message = '¿Precio?') {
    const comment_id = `com-${randomUUID()}`;
    const post_id = await externalPost(postId);
    await notify({ feed: { item: 'comment', verb: 'add', post_id, comment_id, parent_id: post_id, from: { id: '1', name: 'Curioso' }, message, created_time: Math.floor(Date.now() / 1000) } });
    return { comment_id, post_id, comment: (await page()).posts.find((p) => p.id === postId)!.comments.at(-1)! };
  }

  it('4.4 · publicar exige aprobación de propietario o marketing', async () => {
    const mark = randomUUID();
    expect((await propose(ana, { action: 'publicar', message: mark })).status).toBe(403);
    const { body } = await propose(marta, { action: 'publicar', message: mark, link: 'https://ejemplo.com' });
    await new Promise((r) => setTimeout(r, 600));
    expect(callWith(mark)).toBeUndefined();
    expect((await ana.call('POST', `/proposals/${body.id}/approve`, { payloadHash: 'a'.repeat(64) })).status).toBeGreaterThanOrEqual(403);
    expect((await approve(owner, body.id)).status).toBeLessThan(300);
    await ends(body.id, 'executed');
    expect(callWith(mark)).toMatchObject({ path: '/444/feed', body: { message: mark, link: 'https://ejemplo.com' } });
    expect((await page()).posts.find((p) => p.message === mark)).toMatchObject({ editable: true });
  });

  it('4.4 · una foto se publica con su texto, y se ve antes de aprobarla', async () => {
    const mark = randomUUID();
    const fileId = await upload(marta, 'oferta.png', 'image/png', Buffer.from('imagen-de-oferta'));
    const pdf = await upload(marta, 'x.pdf', 'application/pdf', Buffer.from('pdf'));
    expect((await propose(marta, { action: 'publicar', message: 'x', fileId: pdf })).status).toBe(400);
    const { body } = await propose(marta, { action: 'publicar', message: mark, fileId });
    expect(await owner.status(`/files/${fileId}`)).toBe(200);
    expect(await ana.status(`/files/${fileId}`)).toBe(404);
    await approve(owner, body.id);
    await ends(body.id, 'executed');
    expect(callWith(mark)).toMatchObject({ path: '/444/photos' });
    expect(callWith(mark)!.body).toContain('imagen-de-oferta');
  });

  it('4.4 · editar, borrar y responder también son propuestas', async () => {
    const post = await published();
    const target = await externalPost(post.id);
    const text = randomUUID();
    const edit = (await propose(marta, { action: 'editar', postId: post.id, message: text })).body.id;
    const { comment, comment_id } = await commented(post.id);
    const answer = randomUUID();
    const reply = (await propose(marta, { action: 'responder', commentId: comment.id, message: answer })).body.id;
    await new Promise((r) => setTimeout(r, 600));
    expect(callWith(text) ?? callWith(answer)).toBeUndefined();
    await approve(marta, edit);
    await approve(owner, reply);
    await ends(edit, 'executed');
    await ends(reply, 'executed');
    expect(callWith(text)).toMatchObject({ method: 'POST', path: `/${target}`, body: { message: text } });
    expect(callWith(answer)).toMatchObject({ path: `/${comment_id}/comments`, body: { message: answer } });
    const now = (await page()).posts.find((p) => p.id === post.id)!;
    expect(now.message).toBe(text);
    expect(now.comments.at(-1)).toMatchObject({ fromPage: true, message: answer, parentId: comment.id });

    const remove = (await propose(owner, { action: 'borrar', postId: post.id })).body.id;
    await approve(owner, remove);
    await ends(remove, 'executed');
    expect(meta.page.some((c) => c.method === 'DELETE' && c.path === `/${target}`)).toBe(true);
    expect((await page()).posts.some((p) => p.id === post.id)).toBe(false);
  });

  it('4.4 · si cambió en Facebook después de prepararlo, no se aprueba ni sale', async () => {
    const post = await published();
    const { comment, comment_id, post_id } = await commented(post.id);
    const { body } = await propose(marta, { action: 'responder', commentId: comment.id, message: 'Cuesta 10' });
    await notify({ feed: { item: 'comment', verb: 'edited', post_id, comment_id, from: { id: '1' }, message: 'Otra cosa' } });
    expect((await approve(marta, body.id)).body).toMatchObject({ code: 'changed' });
    await notify({ feed: { item: 'comment', verb: 'remove', post_id, comment_id, from: { id: '1' } } });
    expect((await approve(marta, body.id)).body).toMatchObject({ code: 'gone' });
    expect((await propose(marta, { action: 'responder', commentId: comment.id, message: 'x' })).status).toBe(404);
  });

  const schedule = async (seconds: number, message = randomUUID()) => {
    const publishAt = new Date(Date.now() + seconds * 1000).toISOString();
    const { body, status } = await propose(marta, { action: 'publicar', message, publishAt });
    expect(status).toBe(201);
    return { id: body.id as string, message };
  };

  it('4.4 · lo programado sale a su hora, no antes', async () => {
    const { id, message } = await schedule(3);
    await approve(marta, id);
    // Ni aunque el trabajo se adelante.
    await expect(worker.get(ExecutionService).run(id)).rejects.toThrow(/hora programada/);
    await new Promise((r) => setTimeout(r, 1000));
    expect(callWith(message)).toBeUndefined();
    expect((await proposal(id)).state).toBe('approved');
    await ends(id, 'executed');
    expect(callWith(message)).toBeDefined();
    expect((await propose(marta, { action: 'publicar', message: 'x', publishAt: new Date(Date.now() - 1000).toISOString() })).status).toBe(400);
    const late = await schedule(1);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await approve(marta, late.id)).status).toBe(409);
  });

  it('4.4 · al salir se revalida: quien aprobó sin permiso ya, retirada o con parada, no sale', async () => {
    const boss = await createPerson(db, 'marketing');
    const client = new Client(url, await token(boss));
    const a = await schedule(2);
    const b = await schedule(2);
    const c = await schedule(2);
    await approve(client, a.id);
    await approve(marta, b.id);
    await owner.call('PATCH', `/users/${boss.id}`, { role: 'asesor' });
    await marta.call('POST', `/proposals/${b.id}/cancel`);
    await ends(a.id, 'cancelled');
    expect((await proposal(a.id)).error).toMatch(/ya no puede aprobar/);
    await until(async () => (await db.query('select 1 from jobs_outbox where ref_id = $1 and done_at is not null', [b.id])).rowCount === 1, 'trabajo');
    expect((await proposal(c.id)).state).toBe('pending');
    const d = await schedule(30);
    await approve(marta, d.id);
    await owner.call('PUT', '/settings/emergency-stop', { active: true, reason: 'Prueba' });
    await owner.call('PUT', '/settings/emergency-stop', { active: false, reason: 'Fin' });
    expect((await proposal(d.id)).state).toBe('cancelled');
    for (const { message } of [a, b, c, d]) expect(callWith(message)).toBeUndefined();
  });

  it('la lectura periódica trae lo publicado en Facebook y retira lo borrado', async () => {
    const mine = await published();
    const target = await externalPost(mine.id);
    const mark = randomUUID();
    meta.posts = [
      { id: target, message: mine.message, created_time: new Date().toISOString(), permalink_url: 'https://facebook.com/p/1' },
      {
        id: `post-${mark}`, message: mark, created_time: '2026-01-01T10:00:00+0000',
        comments: { data: [{ id: `com-${mark}`, message: 'Genial', created_time: '2026-01-01T11:00:00+0000', from: { id: '9', name: 'Luz' } }] },
      },
    ];
    const sync = () => worker.get(PageSync).run();
    await sync();
    await until(async () => (await page()).posts.some((p) => p.message === mark), 'publicación ajena');
    const other = (await page()).posts.find((p) => p.message === mark)!;
    expect(other).toMatchObject({ editable: false, comments: [{ authorName: 'Luz', message: 'Genial' }] });
    expect((await propose(marta, { action: 'editar', postId: other.id, message: 'x' })).status).toBe(409);
    expect((await page()).posts.find((p) => p.id === mine.id)?.permalink).toBe('https://facebook.com/p/1');
    meta.posts = meta.posts.slice(0, 1);
    await sync();
    await until(async () => !(await page()).posts.some((p) => p.message === mark), 'retirada');
  });

  it('las rutas de la página son de propietario y marketing', async () => {
    expect((await ana.call('GET', '/page')).status).toBe(403);
    expect((await marta.call('GET', '/page')).body).toMatchObject({ connection: { name: 'Página de prueba' } });
  });
});

it('4.5 · la base de datos no conoce otros canales', async () => {
  await expect(admin.query(`insert into conversations (contact_id, channel) select id, 'instagram' from contacts limit 1`)).rejects.toThrow(/check constraint/);
  const { rows } = await admin.query(`select table_name from information_schema.columns where table_schema = 'nexus' and (table_name || column_name) ~* 'insta|\\mig_'`);
  expect(rows).toEqual([]);
});

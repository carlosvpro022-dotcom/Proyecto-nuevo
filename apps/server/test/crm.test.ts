// Fase 5 de punta a punta: embudo, tareas, ventas, permisos y datos personales. Meta, simulada.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  isOptOut, moneyText, parseMoney,
  type Contact, type Conversation, type ImportResult, type Message, type Opportunity, type OpportunityDetail, type OwnProduct, type Sale, type Stage, type Task, type WhatsAppLibrary,
} from '@nexus/contracts';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ExecutionService } from '../src/modules/approvals/execution.service.js';
import { decode, normalizePhone, parseCsv } from '../src/modules/crm/import.service.js';
import { StorageClient } from '../src/modules/files/storage.client.js';
import { WorkerModule } from '../src/worker.module.js';
import { FakeMeta, inbound, newCustomer, pageWebhook, text, webhook, type Customer } from './meta.js';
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
  await admin.query(`update business_profile set currency = 'COP'`);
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
  await until(async () => (await owner.call<WhatsAppLibrary>('GET', '/whatsapp')).body.templates.some((t) => t.name === 'oferta'), 'plantillas');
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

const processed = () =>
  until(async () => !(await db.query('select 1 from webhook_events where processed_at is null')).rowCount, 'avisos procesados');
async function receive(from: Customer, content = text('Hola')) {
  expect(await webhook(url, inbound(from, content).value)).toBe(200);
  await processed();
}
async function chatOf(value: string): Promise<Conversation> {
  const { rows } = await db.query(
    `select v.id from conversations v join contact_identities i on i.contact_id = v.contact_id and i.channel = v.channel where i.value = $1`,
    [value],
  );
  return (await owner.call<Conversation>('GET', `/conversations/${rows[0]?.id}`)).body;
}
async function newChat(name = 'Clienta') {
  const customer = newCustomer(name);
  await receive(customer);
  return { customer, conv: await chatOf(customer.userId!) };
}
async function newMessengerChat() {
  const psid = `psid-${randomUUID()}`;
  await pageWebhook(url, { messaging: [{ sender: { id: psid }, recipient: { id: '444' }, timestamp: Date.now(), message: { mid: `mid.${randomUUID()}`, text: 'Hola' } }] });
  await processed();
  return { psid, conv: await chatOf(psid) };
}
const contact = async (id: string) => (await owner.call<Contact[]>('GET', '/contacts')).body.find((c) => c.id === id);
async function send(as: Client, conv: string, message: object) {
  const messages = (await owner.call<Message[]>('GET', `/conversations/${conv}/messages`)).body;
  return as.call('POST', `/conversations/${conv}/messages`, { id: randomUUID(), seenSeq: Math.max(0, ...messages.map((m) => m.seq)), message });
}
const OFFER = { type: 'template', name: 'oferta', language: 'es', header: [], body: [] };
const allow = (id: string, channel = 'whatsapp') =>
  ana.call('POST', `/contacts/${id}/consents`, { channel, granted: true, evidence: 'Firmó el formulario' });
const newOpportunity = async (as: Client, conversationId: string) => {
  const res = await as.call<Opportunity>('POST', '/opportunities', { conversationId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
};
const item = (unitPriceMinor: number, quantity = 1, name = 'Asesoría') => ({ name, quantity, unitPriceMinor });
const sale = (over: object) => ({ id: randomUUID(), currency: 'COP', items: [item(5_000_000)], ...over });

describe('oportunidades', () => {
  it('5.1 · una conversación se convierte en oportunidad sin escribir nada', async () => {
    const { conv } = await newChat('Rosa');
    await ana.call('POST', `/conversations/${conv.id}/assign`, { from: null, to: ids['ana'] });
    const o = await newOpportunity(owner, conv.id);
    expect(o).toMatchObject({
      title: 'Rosa', contact: { id: conv.contact.id, name: 'Rosa' }, conversationId: conv.id, channel: 'whatsapp', state: 'open',
      owner: { id: ids['ana'] }, stage: { name: 'Nuevo' }, source: 'desconocido',
    });
    expect((await ana.call<Opportunity[]>('GET', `/opportunities?contactId=${conv.contact.id}`)).body).toHaveLength(1);
  });

  it('un asesor no ve ni toca las de otra persona', async () => {
    const { conv } = await newChat();
    await ana.call('POST', `/conversations/${conv.id}/assign`, { from: null, to: ids['ana'] });
    expect((await luis.call('POST', '/opportunities', { conversationId: conv.id })).status).toBe(404);
    const o = await newOpportunity(ana, conv.id);
    expect((await luis.call('GET', `/opportunities/${o.id}`)).status).toBe(404);
    expect((await luis.call('PATCH', `/opportunities/${o.id}`, { title: 'mía' })).status).toBe(404);
    expect((await luis.call('POST', '/tasks', { title: 'x', dueAt: new Date().toISOString(), opportunityId: o.id })).status).toBe(404);
    expect((await luis.call('POST', '/sales', sale({ opportunityId: o.id }))).status).toBe(404);
    expect((await luis.call<Opportunity[]>('GET', '/opportunities')).body.some((x) => x.id === o.id)).toBe(false);
  });

  it('5.2 · el embudo se configura y cada cambio conserva su fecha', async () => {
    const before = (await owner.call<Stage[]>('GET', '/pipeline')).body;
    const added = await marta.call<Stage[]>('PUT', '/pipeline', { stages: [before[0], { name: 'Estudio' }, ...before.slice(1).reverse()] });
    expect(added.body.map((s) => s.name)).toEqual(['Nuevo', 'Estudio', 'Negociación', 'Propuesta', 'Contactado']);
    const study = added.body[1]!;

    const { conv } = await newChat();
    const o = await newOpportunity(ana, conv.id);
    expect((await ana.call('PATCH', `/opportunities/${o.id}`, { stageId: study.id, valueMinor: 150_000_000 })).body).toMatchObject({ valueMinor: 150_000_000, currency: 'COP' });
    // No se quita una etapa con oportunidades abiertas.
    const without = added.body.filter((s) => s.id !== study.id);
    expect((await marta.call('PUT', '/pipeline', { stages: without })).status).toBe(409);
    await ana.call('PATCH', `/opportunities/${o.id}`, { notes: 'Esto no es un cambio de etapa' });
    expect((await ana.call('POST', `/opportunities/${o.id}/lose`, {})).status).toBe(400);
    expect((await ana.call('POST', `/opportunities/${o.id}/lose`, { reason: 'Precio' })).body).toMatchObject({ state: 'lost', lostReason: 'Precio' });
    expect((await ana.call('PATCH', `/opportunities/${o.id}`, { stageId: before[0]!.id })).status).toBe(409);
    expect((await marta.call<Stage[]>('PUT', '/pipeline', { stages: before })).body.map((s) => s.name)).toEqual(before.map((s) => s.name));

    // La etapa retirada sigue en el historial; al reabrir, vuelve a la primera.
    expect((await ana.call('POST', `/opportunities/${o.id}/reopen`)).body).toMatchObject({ state: 'open', stage: { name: 'Nuevo' }, lostReason: null });
    const { history } = (await ana.call<OpportunityDetail>('GET', `/opportunities/${o.id}`)).body;
    expect(history.map((h) => [h.stage, h.state])).toEqual([['Nuevo', 'open'], ['Estudio', 'open'], ['Estudio', 'lost'], ['Nuevo', 'open']]);
    expect(history.every((h) => h.byName && Date.parse(h.at))).toBe(true);
    await expect(db.query('update opportunity_events set at = now() where opportunity_id = $1', [o.id])).rejects.toThrow(/permission denied/);
  });

  it('dos personas no pisan el embudo de la otra', async () => {
    const before = (await owner.call<Stage[]>('GET', '/pipeline')).body;
    expect((await owner.call('PUT', '/pipeline', { stages: [...before, { id: randomUUID(), name: 'Fantasma' }] })).status).toBe(409);
    expect((await owner.call('PUT', '/pipeline', { stages: [] })).status).toBe(400);
    expect((await owner.call('PUT', '/pipeline', { stages: [{ name: 'Uno' }, { name: 'uno' }] })).status).toBe(400);
  });
});

describe('tareas', () => {
  const alerts = async (as: Client) => (await as.call<Task[]>('GET', '/tasks?show=alerts')).body.map((t) => t.id);
  const past = () => new Date(Date.now() - 60_000).toISOString();
  const future = () => new Date(Date.now() + 3_600_000).toISOString();

  it('5.3 · una tarea vencida avisa a su responsable, y solo a esa persona', async () => {
    const { conv } = await newChat('Pilar');
    const o = await newOpportunity(ana, conv.id);
    const created = await ana.call<Task>('POST', '/tasks', { title: 'Llamar', dueAt: future(), opportunityId: o.id, assignedTo: ids['luis'] });
    expect(created.body).toMatchObject({ overdue: false, assignedTo: { id: ids['luis'] }, contact: { name: 'Pilar' }, opportunity: { id: o.id } });
    const id = created.body.id;
    expect(await alerts(luis)).not.toContain(id);
    await admin.query(`update tasks set due_at = now() - interval '1 second' where id = $1`, [id]);
    expect(await alerts(luis)).toContain(id);
    expect(await alerts(ana)).not.toContain(id);
    expect(await alerts(owner)).not.toContain(id);
    // Aplazarla o terminarla quita el aviso.
    await luis.call('PATCH', `/tasks/${id}`, { dueAt: future() });
    expect(await alerts(luis)).not.toContain(id);
    await luis.call('PATCH', `/tasks/${id}`, { dueAt: past() });
    expect(await alerts(luis)).toContain(id);
    expect((await luis.call<Task>('PATCH', `/tasks/${id}`, { done: true })).body.doneAt).toBeTruthy();
    expect(await alerts(luis)).not.toContain(id);
  });

  it('lo vencido de quien ya no está le llega al propietario', async () => {
    const gone = await createPerson(db, 'asesor');
    const { body } = await owner.call<Task>('POST', '/tasks', { title: 'Huérfana', dueAt: past(), assignedTo: gone.id });
    expect(await alerts(owner)).not.toContain(body.id);
    await owner.call('PATCH', `/users/${gone.id}`, { disabled: true });
    expect(await alerts(owner)).toContain(body.id);
    expect((await owner.call('POST', '/tasks', { title: 'x', dueAt: past(), assignedTo: gone.id })).status).toBe(400);
  });

  it('un asesor no ve las tareas ajenas ni pidiéndolas todas', async () => {
    const { body } = await owner.call<Task>('POST', '/tasks', { title: 'Privada', dueAt: future() });
    expect((await ana.call<Task[]>('GET', '/tasks?everyone=true')).body.some((t) => t.id === body.id)).toBe(false);
    expect((await ana.call('PATCH', `/tasks/${body.id}`, { done: true })).status).toBe(404);
    expect((await marta.call<Task[]>('GET', '/tasks?everyone=true')).body.some((t) => t.id === body.id)).toBe(true);
  });
});

describe('ventas', () => {
  it('5.4 · guarda productos, importe, moneda, asesor y origen, y cierra la oportunidad', async () => {
    const { body: product } = await marta.call<OwnProduct>('POST', '/products', { name: 'Plan anual', sku: randomUUID(), priceMinor: 120_000_000 });
    const { conv } = await newChat('Elena');
    const o = await newOpportunity(ana, conv.id);
    await ana.call('PATCH', `/opportunities/${o.id}`, { source: 'recomendacion' });
    const input = sale({ opportunityId: o.id, items: [{ productId: product.id, ...item(110_000_000, 2, 'otro nombre') }, item(500_050)] });
    const res = await ana.call<Sale>('POST', '/sales', input);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      totalMinor: 220_500_050, currency: 'COP', seller: { id: ids['ana'] }, source: 'recomendacion', channel: 'whatsapp', contact: { name: 'Elena' }, cancelled: null,
      items: [{ name: 'Asesoría', quantity: 1, unitPriceMinor: 500_050 }, { name: 'Plan anual', quantity: 2, unitPriceMinor: 110_000_000 }],
    });
    expect((await ana.call<Opportunity>('GET', `/opportunities/${o.id}`)).body.state).toBe('won');
    // Repetir la petición no repite la venta; otra persona no puede usar su identificador.
    expect((await ana.call<Sale>('POST', '/sales', input)).body.id).toBe(res.body.id);
    expect((await owner.call('POST', '/sales', input)).status).toBe(409);
    expect((await ana.call('POST', '/sales', { ...input, id: randomUUID() })).status).toBe(409);
    // Cambiar el catálogo no cambia lo vendido.
    await marta.call('PUT', `/products/${product.id}`, { name: 'Plan nuevo', priceMinor: 1, isActive: false });
    expect((await ana.call<Sale[]>('GET', '/sales')).body.find((s) => s.id === res.body.id)!.items[1]!.name).toBe('Plan anual');
    expect((await luis.call<Sale[]>('GET', '/sales')).body.some((s) => s.id === res.body.id)).toBe(false);
  });

  it('veinte peticiones a la vez son una sola venta', async () => {
    const { conv } = await newChat();
    const o = await newOpportunity(ana, conv.id);
    for (const link of [{ opportunityId: o.id }, { contactId: conv.contact.id }]) {
      const input = sale(link);
      const all = await Promise.all(Array.from({ length: 20 }, () => ana.call('POST', '/sales', input)));
      expect(new Set(all.map((r) => r.status))).toEqual(new Set([201]));
      expect((await db.query('select 1 from sales where id = $1', [input.id])).rowCount).toBe(1);
      expect((await db.query('select 1 from sale_items where sale_id = $1', [input.id])).rowCount).toBe(1);
    }
  });

  it('anular exige motivo, no borra y reabre la oportunidad', async () => {
    const { conv } = await newChat();
    const o = await newOpportunity(ana, conv.id);
    const { body } = await ana.call<Sale>('POST', '/sales', sale({ opportunityId: o.id }));
    expect((await ana.call('POST', `/sales/${body.id}/cancel`, { reason: 'error' })).status).toBe(403);
    expect((await ana.call('POST', `/opportunities/${o.id}/reopen`)).status).toBe(409);
    expect((await marta.call('POST', `/sales/${body.id}/cancel`, {})).status).toBe(400);
    expect((await marta.call<Sale>('POST', `/sales/${body.id}/cancel`, { reason: 'Se arrepintió' })).body.cancelled).toMatchObject({ reason: 'Se arrepintió' });
    expect((await marta.call('POST', `/sales/${body.id}/cancel`, { reason: 'otra vez' })).status).toBe(409);
    expect((await ana.call<Opportunity>('GET', `/opportunities/${o.id}`)).body.state).toBe('open');
    expect((await ana.call('POST', '/sales', sale({ opportunityId: o.id }))).status).toBe(201);
  });

  it('ni la aplicación puede cambiar un importe o guardar una suma que no cuadra', async () => {
    const { conv } = await newChat();
    const { body } = await ana.call<Sale>('POST', '/sales', sale({ contactId: conv.contact.id }));
    await expect(db.query('update sales set total_minor = 1 where id = $1', [body.id])).rejects.toThrow(/permission denied/);
    await expect(db.query('update sale_items set quantity = 9 where sale_id = $1', [body.id])).rejects.toThrow(/permission denied/);
    await expect(db.query('delete from sales where id = $1', [body.id])).rejects.toThrow(/permission denied/);
    await expect(db.query(`insert into sale_items (sale_id, name, quantity, unit_price_minor) values ($1, 'x', 1, 5)`, [body.id])).rejects.toThrow(/no es la suma/);
    await expect(
      db.query(`insert into sales (id, contact_id, source, total_minor, currency, seller_id, sold_at, created_by) values ($1, $2, 'otro', 5, 'COP', $3, now(), $3)`, [
        randomUUID(), conv.contact.id, ids['ana'],
      ]),
    ).rejects.toThrow(/no es la suma/);
  });

  it('rechaza lo que no cuadra: futuro, otra moneda, otro asesor o un producto retirado', async () => {
    const { conv } = await newChat();
    const contactId = conv.contact.id;
    const post = async (over: object, as = ana) => (await as.call('POST', '/sales', sale({ contactId, ...over }))).status;
    expect(await post({ soldAt: new Date(Date.now() + 86_400_000).toISOString() })).toBe(400);
    expect(await post({ currency: 'EUR' })).toBe(409);
    expect(await post({ sellerId: ids['luis'] })).toBe(403);
    expect(await post({ items: [] })).toBe(400);
    expect(await post({ items: [item(-1)] })).toBe(400);
    const { body: old } = await marta.call<OwnProduct>('POST', '/products', { name: 'Retirado', priceMinor: 1, isActive: false });
    expect(await post({ items: [{ productId: old.id, ...item(1) }] })).toBe(409);
    expect(await post({ sellerId: ids['luis'] }, owner)).toBe(201);
  });
});

describe('permisos y bajas', () => {
  it('una plantilla comercial exige permiso anotado; un aviso no', async () => {
    const { conv } = await newChat();
    expect(await send(ana, conv.id, OFFER)).toMatchObject({ status: 409, body: { code: 'no_consent' } });
    expect((await send(ana, conv.id, { type: 'template', name: 'bienvenida', language: 'es', body: ['Ana', '7'] })).status).toBe(201);
    expect((await ana.call('POST', `/contacts/${conv.contact.id}/consents`, { channel: 'whatsapp', granted: true })).status).toBe(400);
    expect((await allow(conv.contact.id)).body.consents).toMatchObject([{ channel: 'whatsapp', granted: true, source: 'equipo', evidence: 'Firmó el formulario' }]);
    expect((await send(ana, conv.id, OFFER)).status).toBe(201);
  });

  it('5.5 · la baja detiene en el acto lo que ya estaba en cola', async () => {
    const { conv } = await newChat();
    await allow(conv.contact.id);
    // Aprobada y a la espera: el trabajo no puede salir hasta dentro de una hora.
    const queued = await withoutRelay(async () => {
      const res = await send(ana, conv.id, OFFER);
      expect(res.status).toBe(201);
      const off = await ana.call<Contact>('POST', `/contacts/${conv.contact.id}/consents`, { channel: 'whatsapp', granted: false });
      expect(off.body.consents[0]!.granted).toBe(false);
      const { rows } = await db.query('select state, cancel_reason from action_proposals where id = $1', [res.body.id]);
      expect(rows[0]).toEqual({ state: 'cancelled', cancel_reason: 'El cliente se dio de baja' });
      return res.body.id as string;
    });
    await worker.get(ExecutionService).run(queued);
    expect(meta.messages.some((m) => m.body.template?.name === 'oferta' && m.body.to === conv.contact.phone)).toBe(false);
    expect(await send(ana, conv.id, OFFER)).toMatchObject({ status: 409, body: { code: 'opted_out' } });
    // Contestar a lo que pregunta sigue siendo posible.
    expect((await send(ana, conv.id, { type: 'text', text: 'Claro, dime' })).status).toBe(201);
  });

  it('la base de datos impide el envío aunque la aplicación no lo mire', async () => {
    const { conv } = await newChat();
    await allow(conv.contact.id);
    await withoutRelay(async () => {
      const { body } = await send(ana, conv.id, OFFER);
      // Una baja apuntada por otra vía, sin retirar lo que estaba en cola.
      await admin.query(`insert into consents (contact_id, channel, granted, source) values ($1, 'whatsapp', false, 'whatsapp')`, [conv.contact.id]);
      await expect(
        db.query('insert into outbound_executions (approval_id) select id from approvals where proposal_id = $1', [body.id]),
      ).rejects.toThrow(/opted_out/);
      await worker.get(ExecutionService).run(body.id);
      expect((await db.query('select state from action_proposals where id = $1', [body.id])).rows[0].state).toBe('cancelled');
    });
  });

  it('baja y envío a la vez: nunca sale después de la baja', async () => {
    for (let i = 0; i < 8; i++) {
      const { conv } = await newChat();
      await allow(conv.contact.id);
      const { body } = await withoutRelay(() => send(ana, conv.id, OFFER));
      const [, off] = await Promise.all([
        worker.get(ExecutionService).run(body.id),
        ana.call('POST', `/contacts/${conv.contact.id}/consents`, { channel: 'whatsapp', granted: false }),
      ]);
      expect(off.status).toBe(200);
      const { rows } = await db.query(
        `select p.state, e.id is not null executed from action_proposals p join approvals a on a.proposal_id = p.id left join outbound_executions e on e.approval_id = a.id where p.id = $1`,
        [body.id],
      );
      expect(rows[0]).toEqual(rows[0].executed ? { state: 'executed', executed: true } : { state: 'cancelled', executed: false });
    }
  });

  it('el cliente se da de baja escribiéndolo o desde WhatsApp, y puede volver', async () => {
    const { customer, conv } = await newChat();
    await allow(conv.contact.id);
    await receive(customer, text('¡BAJA!'));
    expect((await contact(conv.contact.id))!.consents[0]).toMatchObject({ granted: false, source: 'mensaje' });

    const prefer = async (value: string, timestamp: number) => {
      const value_ = { user_preferences: [{ wa_id: customer.phone, user_id: customer.userId, category: 'marketing_messages', value, timestamp }] };
      expect(await webhook(url, value_, { field: 'user_preferences' })).toBe(200);
      await processed();
      return (await contact(conv.contact.id))!.consents[0]!;
    };
    const now = Math.floor(Date.now() / 1000);
    // Un aviso atrasado no deshace la baja.
    expect((await prefer('resume', now - 3600)).granted).toBe(false);
    await new Promise((r) => setTimeout(r, 1_100));
    expect(await prefer('resume', Math.floor(Date.now() / 1000))).toMatchObject({ granted: true, source: 'whatsapp' });
    await new Promise((r) => setTimeout(r, 1_100));
    expect((await prefer('stop', Math.floor(Date.now() / 1000))).granted).toBe(false);
    expect((await db.query('select 1 from consents where contact_id = $1', [conv.contact.id])).rowCount).toBe(4);
    await expect(db.query('update consents set granted = true')).rejects.toThrow(/permission denied/);
  });

  it('reconoce una baja solo cuando no dice otra cosa', () => {
    for (const yes of ['BAJA', 'Baja.', 'Stop', 'no más mensajes', 'Quiero darme de baja']) expect(isOptOut(yes), yes).toBe(true);
    for (const no of ['¿La cuota baja si pago antes?', 'no', '', null, 'dar de baja mi plan anterior']) expect(isOptOut(no), String(no)).toBe(false);
  });

  it('unir y separar fichas no pierde bajas, oportunidades ni ventas', async () => {
    const wa = (await newChat('Dos canales')).conv;
    const fb = (await newMessengerChat()).conv;
    const waOpp = await newOpportunity(ana, wa.id);
    const fbOpp = await newOpportunity(ana, fb.id);
    await allow(fb.contact.id, 'messenger');
    const joined = await ana.call<Contact>('POST', `/contacts/${wa.contact.id}/merge`, { from: fb.contact.id });
    expect(joined.body.consents).toMatchObject([{ channel: 'messenger', granted: true }]);
    expect((await ana.call<Opportunity[]>('GET', `/opportunities?contactId=${wa.contact.id}`)).body.map((o) => o.id).sort()).toEqual([waOpp.id, fbOpp.id].sort());
    // Mientras están unidas: una baja y otra oportunidad con su venta por Messenger.
    await ana.call('POST', `/contacts/${wa.contact.id}/consents`, { channel: 'messenger', granted: false });
    const later = await newOpportunity(ana, fb.id);
    const sold = await ana.call<Sale>('POST', '/sales', sale({ opportunityId: later.id }));
    expect(sold.body).toMatchObject({ channel: 'messenger', contact: { id: wa.contact.id } });

    await ana.call('POST', `/contacts/${wa.contact.id}/unmerge`);
    expect((await contact(fb.contact.id))!.consents).toMatchObject([{ channel: 'messenger', granted: false }]);
    const of = async (id: string) => (await ana.call<Opportunity[]>('GET', `/opportunities?contactId=${id}`)).body.map((o) => o.id).sort();
    expect(await of(wa.contact.id)).toEqual([waOpp.id]);
    expect(await of(fb.contact.id)).toEqual([fbOpp.id, later.id].sort());
    expect((await ana.call<Sale[]>('GET', '/sales')).body.find((s) => s.id === sold.body.id)!.contact.id).toBe(fb.contact.id);
  });
});

describe('datos personales', () => {
  /** Un contacto con de todo: mensajes, adjunto, notas, tarea, oportunidad y venta. */
  async function complete() {
    const customer = newCustomer('Persona Completa');
    const media = `foto-${randomUUID()}`;
    const bytes = Buffer.from(`imagen de ${media}`);
    meta.media.set(media, { mime: 'image/jpeg', bytes });
    await receive(customer, text('mi cédula es 12345'));
    await receive(customer, { type: 'image', image: { id: media, caption: 'secreto-pie' } } as never);
    const conv = await chatOf(customer.userId!);
    const id = conv.contact.id;
    await until(async () => (await owner.call<Message[]>('GET', `/conversations/${conv.id}/messages`)).body.every((m) => m.file?.state !== 'pending'), 'descarga');
    await owner.call('PATCH', `/contacts/${id}`, { name: 'Nombre Secreto', notes: 'nota-secreta' });
    await allow(id);
    const { body: reply } = await send(ana, conv.id, { type: 'text', text: 'respuesta-secreta' });
    await until(async () => (await db.query(`select 1 from action_proposals where id = $1 and state = 'executed'`, [reply.id])).rowCount === 1, 'envío');
    const o = await newOpportunity(owner, conv.id);
    await owner.call('PATCH', `/opportunities/${o.id}`, { notes: 'secreto-comercial' });
    await owner.call('POST', '/tasks', { title: 'Llamar a Nombre Secreto', dueAt: new Date().toISOString(), opportunityId: o.id });
    const { body: s } = await owner.call<Sale>('POST', '/sales', sale({ opportunityId: o.id }));
    const { rows } = await db.query('select file_id from messages where conversation_id = $1 and file_id is not null', [conv.id]);
    return { customer, conv, id, bytes, sale: s, file: rows[0].file_id as string, reply: reply.id as string };
  }

  it('5.6 · se entrega una copia completa, con sus adjuntos', async () => {
    const p = await complete();
    const cookie = [...owner.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(`${url}/api/contacts/${p.id}/export`, { headers: { cookie } });
    expect(res.headers.get('content-type')).toBe('application/zip');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-export-'));
    const file = path.join(dir, 'datos.zip');
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    // Lo abre una herramienta ajena, que además comprueba cada suma.
    const read = (name: string) =>
      execFileSync('python3', ['-I', '-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;sys.stdout.buffer.write(z.read(sys.argv[2]) if sys.argv[2] else "\\n".join(z.namelist()).encode())', file, name]);
    const names = read('').toString().split('\n');
    expect(names).toHaveLength(2);
    expect(read(names[1]!)).toEqual(p.bytes);
    const data = JSON.parse(read('datos.json').toString());
    fs.rmSync(dir, { recursive: true });
    for (const known of ['Nombre Secreto', 'nota-secreta', 'mi cédula es 12345', 'secreto-pie', 'respuesta-secreta', 'secreto-comercial', p.customer.phone!, p.customer.userId!]) {
      expect(JSON.stringify(data)).toContain(known);
    }
    expect(data.ventas).toMatchObject([{ importe_minimo: 5_000_000, moneda: 'COP' }]);
    expect((await db.query(`select 1 from audit_log where action = 'contacto.exportado' and entity_id = $1`, [p.id])).rowCount).toBe(1);
  });

  it('5.6 · borrar no deja rastro de la persona en ninguna tabla ni en el almacén', async () => {
    const p = await complete();
    expect((await owner.call('DELETE', `/contacts/${p.id}`)).body).toEqual({ ok: true });

    const { rows: tables } = await admin.query(`select table_name from information_schema.tables where table_schema = 'nexus' and table_type = 'BASE TABLE'`);
    const secrets = ['Nombre Secreto', 'Persona Completa', 'nota-secreta', '12345', 'secreto-pie', 'respuesta-secreta', 'secreto-comercial', 'Firmó', p.customer.phone!, p.customer.userId!];
    expect(tables.length).toBeGreaterThan(25);
    for (const { table_name: table } of tables) {
      // Solo sus filas: otras pruebas usan los mismos textos. Lo suyo exclusivo se busca en todas.
      const { rows } = await admin.query(`select t::text row from ${table} t where t::text like any($1)`, [[`%${p.customer.phone}%`, `%${p.customer.userId}%`, `%${p.id}%`, `%${p.conv.id}%`]]);
      for (const secret of secrets) expect(rows.filter((r) => r.row.includes(secret)), `${secret} en ${table}`).toEqual([]);
    }
    await until(async () => (await db.query(`select 1 from files where id = $1 and state = 'erased'`, [p.file])).rowCount === 1, 'adjunto eliminado');
    await expect(worker.get(StorageClient).get(p.file)).rejects.toThrow();
    expect((await owner.call('GET', `/files/${p.file}`)).status).toBe(404);

    // La persona desaparece de las pantallas; la venta queda en las cuentas sin su nombre.
    expect(await contact(p.id)).toBeUndefined();
    expect((await owner.call('GET', `/conversations/${p.conv.id}`)).status).toBe(404);
    expect((await owner.call<Sale[]>('GET', '/sales')).body.find((s) => s.id === p.sale.id)).toMatchObject({ totalMinor: 5_000_000, contact: { name: 'Contacto borrado' } });
    // Consta quién aprobó qué, sin el contenido.
    const { rows } = await db.query('select p.payload, p.payload_hash = a.approved_hash same from action_proposals p join approvals a on a.proposal_id = p.id where p.id = $1', [p.reply]);
    expect(rows[0]).toEqual({ payload: { conversationId: p.conv.id }, same: true });
    // Si vuelve a escribir, es alguien nuevo.
    await receive(p.customer);
    const again = await chatOf(p.customer.userId!);
    expect(again.contact.id).not.toBe(p.id);
    expect(again.contact.consents).toEqual([]);
  });

  it('borra también la ficha unida, y no lo hace con un envío a medias', async () => {
    const wa = (await newChat('Unida')).conv;
    const fb = await newMessengerChat();
    await ana.call('POST', `/contacts/${wa.contact.id}/merge`, { from: fb.conv.contact.id });
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    meta.behaviour = async (s) => {
      if (s.body.to === wa.contact.phone) await held;
      return true;
    };
    const { body } = await send(ana, wa.id, { type: 'text', text: 'en camino' });
    await until(async () => (await db.query(`select 1 from action_proposals where id = $1 and state = 'executing'`, [body.id])).rowCount === 1, 'saliendo');
    expect((await owner.call('DELETE', `/contacts/${wa.contact.id}`)).status).toBe(409);
    expect(await contact(wa.contact.id)).toBeDefined();
    release();
    await until(async () => (await db.query(`select 1 from action_proposals where id = $1 and state = 'executed'`, [body.id])).rowCount === 1, 'enviado');
    expect((await owner.call('DELETE', `/contacts/${wa.contact.id}`)).status).toBe(200);
    expect((await db.query('select 1 from contact_identities where value = $1', [fb.psid])).rowCount).toBe(0);
    expect((await db.query('select 1 from contact_merges where into_contact = $1', [wa.contact.id])).rowCount).toBe(0);
  });

  it('el contenido de una propuesta viva sigue siendo intocable', async () => {
    const { conv } = await newChat();
    await allow(conv.contact.id);
    await withoutRelay(async () => {
      const { body } = await send(ana, conv.id, OFFER);
      await expect(db.query('update action_proposals set erased_at = now() where id = $1', [body.id])).rejects.toThrow(/cerrada/);
      await expect(db.query(`update action_proposals set payload = payload || '{"x":1}' where id = $1`, [body.id])).rejects.toThrow(/inmutable/);
      await ana.call('POST', `/contacts/${conv.contact.id}/consents`, { channel: 'whatsapp', granted: false });
    });
  });
});

describe('importación', () => {
  const upload = async (body: string | Buffer, query: string, as = marta) => {
    const res = await fetch(`${url}/api/contacts/import?${query}`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: [...as.cookies].map(([k, v]) => `${k}=${v}`).join('; '), 'content-type': 'application/octet-stream' },
      body: new Uint8Array(Buffer.from(body as string)),
    });
    return { status: res.status, body: (await res.json()) as ImportResult };
  };
  const phone = () => `3${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

  it('5.7 · importa sin duplicar y sin dar permiso a nadie', async () => {
    const { customer, conv } = await newChat('Ya estaba');
    const [a, b] = [phone(), phone()];
    const csv = [
      'Nombre;Teléfono;Notas;Consentimiento',
      `"Gómez; Ana";${a.slice(0, 3)} ${a.slice(3)};"dos\nlíneas";sí`,
      `Repetida;+57 ${a};;sí`,
      `Benito;0057${b};;sí`,
      `Otro nombre;+${customer.phone};pisar notas;sí`,
      'Sin número;;;sí',
      'Mal;12ab;;sí',
    ].join('\r\n');
    const expected = { rows: 6, created: 2, existing: 1, repeated: 1, invalidCount: 2 };
    const count = async () => (await db.query('select 1 from contact_identities where value = any($1)', [[`57${a}`, `57${b}`]])).rowCount;
    expect((await upload(csv, 'prefix=57')).body).toMatchObject({ applied: false, ...expected, invalid: [{ line: 7, reason: 'Falta el teléfono' }, { line: 8, reason: 'El teléfono no es válido' }] });
    expect(await count()).toBe(0);
    expect((await upload(csv, 'prefix=57&apply=true')).body).toMatchObject({ applied: true, ...expected });
    expect(await count()).toBe(2);
    expect((await upload(csv, 'prefix=57&apply=true')).body).toMatchObject({ created: 0, existing: 3 });

    const added = (await owner.call<Contact[]>('GET', `/contacts?q=${a}`)).body;
    expect(added).toMatchObject([{ name: 'Gómez; Ana', phone: `57${a}`, notes: 'dos\nlíneas', consents: [], conversations: [] }]);
    expect(await contact(conv.contact.id)).toMatchObject({ name: 'Ya estaba', notes: null });
    // Sin permiso no se le puede mandar una oferta.
    const chat = await ana.call<Conversation>('POST', '/conversations', { phone: `+57${a}` });
    expect(chat.body.contact.id).toBe(added[0]!.id);
    expect(await send(ana, chat.body.id, OFFER)).toMatchObject({ status: 409, body: { code: 'no_consent' } });
  });

  it('dos importaciones a la vez no duplican', async () => {
    const numbers = Array.from({ length: 200 }, phone);
    const csv = ['telefono', ...numbers].join('\n');
    const both = await Promise.all([upload(csv, 'prefix=57&apply=true'), upload(csv, 'prefix=57&apply=true')]);
    expect(both.map((r) => r.body.created).sort((x, y) => x - y)).toEqual([0, new Set(numbers).size]);
  });

  it('admite 10.000 filas y rechaza lo que no entiende', async () => {
    const start = Number(`3${String(Date.now()).slice(-9)}`);
    const many = ['telefono,nombre', ...Array.from({ length: 10_000 }, (_, i) => `${start + i},P${i}`)].join('\n');
    expect((await upload(many, 'prefix=57&apply=true')).body.created).toBeGreaterThan(9_990);
    expect((await upload(`${many}\n3000000000,x`, 'prefix=57')).status).toBe(400);
    expect((await upload('nombre\nAna', 'prefix=57')).status).toBe(400);
    expect((await upload('', 'prefix=57')).status).toBe(400);
    expect((await upload('telefono\n1', 'prefix=abc')).status).toBe(400);
    expect((await upload(Buffer.alloc(5 * 1024 * 1024 + 1, 'a'), 'prefix=57')).status).toBe(413);
  });

  it('lee lo que guarda Excel', () => {
    expect(decode(Buffer.from([0x54, 0x65, 0x6c, 0xe9, 0x66, 0x6f, 0x6e, 0x6f]))).toBe('Teléfono');
    expect(parseCsv('\ufeffa\tb\n"x ""y"""\t2\n\n')).toEqual([{ line: 1, cells: ['a', 'b'] }, { line: 2, cells: ['x "y"', '2'] }]);
    expect(normalizePhone('300 123-4567', '57')).toBe('573001234567');
    expect(normalizePhone('573001234567', '57')).toBe('573001234567');
    expect(normalizePhone('+34 600 111 222', '57')).toBe('34600111222');
    expect(normalizePhone('3,00E+09', '57')).toBeNull();
    expect(normalizePhone('3001234567 / 3017654321', '57')).toBeNull();
  });
});

describe('dinero', () => {
  it('entiende un importe como se escribe aquí', () => {
    for (const [t, currency, minor] of [
      ['1.500.000', 'COP', 1_500_000], ['1500000', 'COP', 1_500_000], ['$ 1,500,000', 'COP', 1_500_000], ['0', 'COP', 0],
      ['1.500,50', 'USD', 150_050], ['1500.5', 'USD', 150_050], ['12', 'USD', 1_200],
    ] as const) {
      expect(parseMoney(t, currency), t).toBe(minor);
    }
    for (const t of ['', 'mil', '-5', '1.50.0', '1500,50', '12.34,5']) expect(parseMoney(t, 'COP'), t).toBeNull();
    expect(moneyText(1_500_000, 'COP')).toContain('1.500.000');
    expect(moneyText(150_050, 'USD')).toContain('1.500,50');
  });
});

/** Aparta los trabajos nuevos mientras dura `work`, como si la cola fuera con retraso. */
async function withoutRelay<T>(work: () => Promise<T>): Promise<T> {
  await admin.query(`alter table jobs_outbox alter column run_at set default now() + interval '1 hour'`);
  try {
    return await work();
  } finally {
    await admin.query('alter table jobs_outbox alter column run_at set default now()');
  }
}

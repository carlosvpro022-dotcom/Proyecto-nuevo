// Fase 7 en un navegador real: de la investigación a los resultados, con sus dos aprobaciones, y un envío a varias personas. Meta y Anthropic, simulados.
import { expect, test, type Page } from '@playwright/test';
import { today } from '../apps/server/test/ads.js';
import { FakeClaude, found, research } from '../apps/server/test/claude.js';
import { FakeMeta, inbound, newCustomer, text, webhook } from '../apps/server/test/meta.js';
import { createOwner, join } from './entrar.js';

const meta = new FakeMeta(4556);
const claude = new FakeClaude(4558);
test.beforeAll(async () => {
  await meta.start();
  await claude.start();
});
test.afterAll(async () => {
  await meta.stop();
  await claude.stop();
});

const go = (page: Page, tab: string) => page.getByRole('navigation', { name: 'Marketing y publicidad' }).getByRole('link', { name: tab, exact: true }).click();
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Departamentos' }).getByRole('link', { name }).click();
const local = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

test('una campaña de principio a fin, con dos aprobaciones', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const { env } = info.config.metadata as { env: Record<string, string> };
  const unique = Date.now();
  const owner = await join(browser, createOwner(env, `duena-mk-${unique}@pruebas.local`, 'Dueña'), true);
  await owner.context().route('https://www.facebook.com/**', (r) => r.fulfill({ contentType: 'text/html', body: '<p>Pintado por Meta</p>' }));
  const shot = async (name: string) => {
    await owner.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
    await owner.setViewportSize({ width: 390, height: 844 });
    expect(await owner.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name} cabe en un móvil`).toBe(true);
    await owner.screenshot({ path: info.outputPath(`${name}-movil.png`), fullPage: true });
    await owner.setViewportSize({ width: 1280, height: 720 });
  };
  const put = (path: string, body: object) =>
    owner.evaluate(async ([p, b]) => (await fetch(`/api${p}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: b! })).status, [path, JSON.stringify(body)]);

  await menu(owner, 'Configuración y seguridad');
  await owner.getByLabel('Zona horaria').selectOption('America/Bogota');
  await owner.getByLabel('País').fill('CO');
  await owner.getByLabel('Moneda').fill('COP');
  await owner.getByRole('textbox', { name: 'Nombre' }).first().fill('Negocio de prueba');
  await owner.getByRole('button', { name: 'Guardar' }).first().click();
  await expect(owner.getByText('Guardado')).toBeVisible();
  expect(await put('/ai/settings', { enabled: true, model: 'claude-opus-5-6', autoDraft: false, autoAnalysis: false, monthlyCapUsd: 50 })).toBe(200);

  // Cuenta conectada y topes.
  await menu(owner, 'Marketing y publicidad');
  await owner.getByRole('button', { name: 'Actualizar ahora' }).click();
  await expect(owner.getByText('Cuenta de prueba')).toBeVisible({ timeout: 20_000 });
  await expect(owner.getByText('Todavía no hay topes')).toBeVisible();
  await owner.getByRole('button', { name: 'Fijar los topes' }).click();
  await owner.getByLabel('Por campaña (COP)').fill('500.000');
  await owner.getByLabel('Por mes (COP)').fill('2.000.000');
  await owner.getByLabel('Por día (COP)').fill('200.000');
  await owner.getByRole('button', { name: 'Guardar los topes' }).click();
  await expect(owner.getByText('Todavía no hay topes')).toHaveCount(0);

  // Investigación con fuentes, y de ahí la estrategia.
  claude.behaviour = (a) =>
    a.task === 'buscar'
      ? found([{ url: 'https://www.example.org/motos', title: 'Informe del sector', cited_text: 'En 2026 se matricularon 900.000 motos.' }])
      : a.task === 'investigar'
        ? research({ hallazgos: [{ texto: 'Se matricularon 900.000 motos en 2026.', fuente: 'W1' }, { texto: 'El 75 % paga de contado.', fuente: 'W1' }] })
        : (undefined as never);
  await go(owner, 'Estrategia');
  await owner.getByLabel('¿Qué quieres conseguir?').fill('Más solicitudes de crédito para motos');
  await owner.getByRole('button', { name: 'Investigar' }).click();
  await expect(owner.getByText('Se matricularon 900.000 motos en 2026.')).toBeVisible({ timeout: 20_000 });
  await expect(owner.getByText('El 75 % paga de contado.')).toHaveCount(0);
  await owner.getByText('Fuentes (1)').click();
  await expect(owner.getByRole('link', { name: 'Informe del sector' })).toHaveAttribute('href', 'https://www.example.org/motos');
  await owner.getByText('Estrategia que propone').click();
  await shot('estrategia');
  await owner.getByRole('button', { name: 'Guardar estrategia' }).click();
  await expect(owner.getByRole('article', { name: 'Motos sin vueltas' })).toContainText('Versión 1');

  // Público, con las listas de Meta.
  await go(owner, 'Públicos');
  await owner.getByRole('button', { name: 'Público nuevo' }).click();
  await owner.getByLabel('Nombre del público').fill('Medellín');
  await owner.getByRole('textbox', { name: 'Buscar ciudad' }).fill('mede');
  await owner.getByRole('button', { name: 'Buscar ciudad en Meta' }).click();
  await owner.getByRole('button', { name: 'Añadir Medellín, Antioquia' }).click({ timeout: 20_000 });
  await shot('publico');
  await owner.getByRole('button', { name: 'Guardar público' }).click();
  await expect(owner.getByRole('article', { name: 'Medellín' })).toContainText('Entre 120.000 y 180.000', { timeout: 20_000 });

  // Anuncio, con texto de la IA.
  const photo = await owner.screenshot({ clip: { x: 300, y: 0, width: 500, height: 500 } });
  await go(owner, 'Anuncios');
  await owner.getByRole('button', { name: 'Proponer textos' }).click();
  await owner.getByRole('button', { name: 'Usar este texto' }).click({ timeout: 20_000 });
  await owner.getByLabel('Nombre interno').fill('Moto roja');
  await owner.getByLabel('Imagen').setInputFiles({ name: 'moto.png', mimeType: 'image/png', buffer: photo });
  await owner.getByRole('button', { name: 'Guardar anuncio' }).click();
  await expect(owner.getByRole('article', { name: 'Moto roja' })).toContainText('Tu moto, más cerca');
  await shot('anuncios');

  // Campaña: se guarda, se propone, y solo al aprobar existe en Meta, en pausa.
  const name = `Enero ${unique}`;
  await go(owner, 'Campañas');
  await owner.getByRole('button', { name: 'Campaña nueva' }).click();
  await owner.getByLabel('Nombre de la campaña').fill(name);
  await owner.getByRole('checkbox', { name: /Moto roja/ }).check();
  await owner.getByRole('checkbox', { name: 'Reels de Facebook' }).check();
  await owner.getByLabel('Presupuesto total (COP)').fill('600.000');
  await owner.getByLabel('Empieza').fill(local(Date.now() + 600_000));
  await owner.getByLabel('Termina').fill(local(Date.now() + 5 * 86_400_000));
  await shot('campana-nueva');
  await owner.getByRole('button', { name: 'Guardar borrador' }).click();
  const campaign = owner.getByRole('article', { name });
  await campaign.getByRole('button', { name: 'Proponer crearla en pausa' }).click();
  await expect(campaign.getByRole('alert')).toContainText('tope por campaña');
  await campaign.getByRole('button', { name: 'Cambiar' }).click();
  await owner.getByLabel('Presupuesto total (COP)').fill('400.000');
  await owner.getByRole('button', { name: 'Guardar borrador' }).click();
  await campaign.getByRole('button', { name: 'Proponer crearla en pausa' }).click();
  await campaign.getByRole('link', { name: 'Ver en Aprobaciones' }).click();
  const creation = owner.getByRole('article', { name: `Crear en pausa «${name}»` });
  for (const what of ['400.000', 'Medellín, Antioquia y 30 km alrededor', 'Noticias de Facebook, Reels de Facebook', 'Tu moto, más cerca', 'Productos y servicios financieros', 'hora de Bogota']) {
    await expect(creation).toContainText(what);
  }
  await expect(creation.getByRole('img')).toBeVisible();
  await shot('aprobar-campana');
  expect(meta.ads.of('campaigns')).toHaveLength(0);
  await creation.getByRole('button', { name: /Aprobar gasto de hasta .*400\.000/ }).click();
  await expect(creation).toContainText('Hecha', { timeout: 20_000 });
  expect(meta.ads.named('campaigns', name)['status']).toBe('PAUSED');

  await menu(owner, 'Marketing y publicidad');
  await go(owner, 'Campañas');
  await campaign.getByRole('button', { name: 'Proponer activarla' }).click({ timeout: 20_000 });
  await menu(owner, 'Aprobaciones');
  const activation = owner.getByRole('article', { name: `Activar «${name}»` });
  await activation.getByRole('button', { name: 'Ver como lo muestra Meta' }).click();
  await expect(activation.frameLocator('iframe').getByText('Pintado por Meta')).toBeVisible();
  await activation.getByRole('button', { name: /Aprobar gasto/ }).click();
  await expect(activation).toContainText('Hecha', { timeout: 20_000 });
  expect(meta.ads.named('campaigns', name)['status']).toBe('ACTIVE');

  // Alguien escribe desde el anuncio, y alguien sube el presupuesto directamente en Meta.
  const ad = meta.ads.of('ads')[0]!;
  const client = `Julia ${unique}`;
  await webhook(env['API_URL']!, inbound(newCustomer(client), text('Vi el anuncio'), { referral: { source_type: 'ad', source_id: ad.id } }).value);
  meta.ads.spend = [{ ad_id: ad.id, campaign_id: meta.ads.named('campaigns', name).id, date_start: today(), spend: '31500', impressions: '2100', clicks: '44', chats: 1 }];
  meta.ads.named('adsets', name)['lifetime_budget'] = 450_000;
  await menu(owner, 'Marketing y publicidad');
  await owner.getByRole('button', { name: 'Actualizar ahora' }).click();
  await expect(owner.getByText(/Este mes se han gastado .*31\.500/)).toBeVisible({ timeout: 20_000 });
  await shot('resumen');
  await go(owner, 'Campañas');
  await expect(campaign.getByRole('alert')).toContainText('450.000');
  await shot('diferencia');
  await campaign.getByRole('button', { name: 'Dar por bueno lo que hay en Meta' }).click();
  await expect(campaign.getByRole('alert')).toHaveCount(0);
  await go(owner, 'Resultados');
  await expect(owner.getByRole('row', { name: /Moto roja/ })).toContainText('31.500');
  await expect(owner.getByText('Coincide con el total que da Meta')).toBeVisible();
  await expect(owner.getByText('Sin atribuir:')).toBeVisible();
  await shot('resultados');

  // Envío a varias personas: lista, exclusiones y coste antes de aprobar.
  await owner.evaluate(async (who) => {
    const send = (method: string, path: string, body?: object) =>
      fetch(`/api${path}`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }).then((r) => r.json());
    const list = (await send('GET', '/contacts')) as Array<{ id: string; name: string }>;
    await send('POST', `/contacts/${list.find((c) => c.name === who)!.id}/consents`, { channel: 'whatsapp', granted: true, evidence: 'Lo dijo en el local' });
  }, client);
  await go(owner, 'Envíos');
  await owner.getByRole('button', { name: 'Envío nuevo' }).click();
  await expect(owner.getByRole('status').filter({ hasText: 'Lo recibirían' })).toContainText('Quedan fuera');
  await owner.getByLabel('Nombre del envío').fill(`Promo ${unique}`);
  await owner.getByLabel('Plantilla').selectOption('campana/es');
  await owner.getByLabel('Texto: hueco 1').fill('{nombre}');
  await owner.getByLabel('Texto: hueco 2').fill('un plan para tu moto');
  await owner.getByLabel('Lo que cobra Meta por mensaje (COP)').fill('60');
  await owner.getByLabel(/^Enviar solo de lunes a viernes/).uncheck();
  await shot('envio-nuevo');
  const before = meta.messages.length;
  await owner.getByRole('button', { name: 'Enviar a aprobación' }).click();
  await expect(owner.getByRole('article', { name: `Promo ${unique}` })).toContainText('Pendiente de aprobar');
  expect(meta.messages.length).toBe(before);
  await menu(owner, 'Aprobaciones');
  const mass = owner.getByRole('article', { name: new RegExp(`Promo ${unique}`) });
  await expect(mass).toContainText('Quedan fuera');
  await shot('aprobar-envio');
  await mass.getByRole('button', { name: /Aprobar gasto/ }).click();
  await expect.poll(() => meta.messages.slice(before).map((m) => m.body.template?.components[0].parameters[0].text), { timeout: 20_000 }).toContain('Julia');
  await menu(owner, 'Marketing y publicidad');
  await go(owner, 'Envíos');
  await expect(owner.getByRole('article', { name: `Promo ${unique}` })).toContainText('Terminado', { timeout: 20_000 });

  // La parada no pausa lo que ya corre en Meta, y la pantalla lo dice.
  expect(await put('/settings/emergency-stop', { active: true, reason: 'Prueba' })).toBe(200);
  await expect(owner.getByText('Las campañas que ya estaban activas siguen gastando')).toBeVisible({ timeout: 15_000 });
  expect(await put('/settings/emergency-stop', { active: false, reason: 'Ya' })).toBe(200);
});

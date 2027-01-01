// Fase 4 en un navegador real: Messenger en la bandeja, contacto de dos canales y página. Meta, simulada.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { FakeMeta, inbound, newCustomer, pageWebhook, text, webhook } from '../apps/server/test/meta.js';
import { createOwner, join } from './entrar.js';

const meta = new FakeMeta(4556);
test.beforeAll(() => meta.start());
test.afterAll(() => meta.stop());

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC', 'base64');

test('Messenger, ficha de dos canales y página de Facebook', async ({ browser }, info) => {
  test.setTimeout(100_000);
  const { env } = info.config.metadata as { env: Record<string, string> };
  const api = env['API_URL']!;
  const unique = Date.now();
  const owner = await join(browser, createOwner(env, `duena-fb-${unique}@pruebas.local`, 'Dueña'), true);
  await owner.getByRole('link', { name: 'Configuración y seguridad' }).click();
  await owner.getByRole('textbox', { name: 'Nombre' }).last().fill('Asesora');
  await owner.getByLabel('Correo').fill(`asesora-fb-${unique}@pruebas.local`);
  await owner.getByRole('button', { name: 'Invitar' }).click();
  const agent = await join(browser, await owner.getByTestId('enlace').innerText(), false);

  // La misma persona escribe por los dos canales y aparece en la misma bandeja.
  const wa = newCustomer('Marta WhatsApp');
  const psid = `psid-${unique}`;
  const says = (body: string) =>
    pageWebhook(api, { messaging: [{ sender: { id: psid }, recipient: { id: '444' }, timestamp: Date.now(), message: { mid: `mid.${randomUUID()}`, text: body } }] });
  await webhook(api, inbound(wa, text('Hola por WhatsApp')).value);
  await says('Hola por Messenger');
  await agent.getByRole('link', { name: 'Atención y conversaciones' }).click();
  const fbRow = agent.getByRole('button', { name: /Marta Ríos/ });
  await expect(fbRow).toContainText('Messenger', { timeout: 10_000 });
  await expect(agent.getByRole('button', { name: /Marta WhatsApp/ })).toContainText('WhatsApp');
  await agent.getByLabel('Filtrar por canal').selectOption('messenger');
  await expect(agent.getByRole('button', { name: /Marta WhatsApp/ })).toHaveCount(0);

  // Responde por Messenger, sin las opciones que solo tiene WhatsApp.
  await fbRow.click();
  await expect(agent.getByRole('log')).toContainText('Hola por Messenger');
  await expect(agent.getByRole('button', { name: 'Archivo', exact: true })).toBeVisible();
  await expect(agent.getByRole('button', { name: 'Plantilla' })).toHaveCount(0);
  await agent.getByLabel('Escribe un mensaje').fill('Buenas, ¿en qué te ayudo?');
  await agent.getByLabel('Escribe un mensaje').press('Enter');
  await expect.poll(() => meta.page.some((c) => c.body?.message?.text === 'Buenas, ¿en qué te ayudo?')).toBe(true);
  await agent.getByLabel('Elegir archivo').setInputFiles({ name: 'foto.png', mimeType: 'image/png', buffer: PNG });
  await expect(agent.getByLabel('Texto (opcional)')).toHaveCount(0);
  await agent.getByRole('button', { name: 'Enviar archivo' }).click();
  await expect(agent.getByRole('log').getByAltText('Foto adjunta')).toBeVisible();

  // Une las dos fichas, salta de un canal a otro y las separa.
  await agent.getByRole('button', { name: 'Ficha' }).click();
  await agent.getByRole('button', { name: 'Unir con otra ficha' }).click();
  await agent.getByLabel('Buscar la otra ficha').fill('Marta W');
  await agent.getByRole('button', { name: 'Unir con Marta WhatsApp' }).click();
  await expect(agent.getByText('Unida con la ficha de')).toBeVisible();
  await agent.screenshot({ path: info.outputPath('unida.png') });
  await agent.keyboard.press('Escape');
  await agent.getByRole('link', { name: 'Ver su WhatsApp' }).click();
  await expect(agent.getByRole('log')).toContainText('Hola por WhatsApp');
  await expect(agent.getByRole('button', { name: 'Plantilla' })).toBeVisible();
  await agent.getByRole('link', { name: 'Ver su Messenger' }).click();
  await expect(agent.getByRole('log')).toContainText('Hola por Messenger');
  await agent.screenshot({ path: info.outputPath('messenger.png') });
  await agent.getByRole('button', { name: 'Ficha' }).click();
  await agent.getByRole('button', { name: 'Separar las fichas' }).click();
  await expect(agent.getByRole('button', { name: 'Unir con otra ficha' })).toBeVisible();
  await agent.keyboard.press('Escape');

  // La página es de propietario y marketing.
  await expect(agent.getByText('Marketing y publicidad')).toHaveCount(0);
  await owner.getByRole('link', { name: 'Marketing y publicidad' }).click();
  await owner.getByRole('navigation', { name: 'Marketing y publicidad' }).getByRole('link', { name: 'Página' }).click();
  // El worker arranca antes que esta Meta: su primera lectura pudo fallar.
  await owner.getByRole('button', { name: 'Actualizar ahora' }).click();
  await expect(owner.getByText('Página de prueba')).toBeVisible({ timeout: 20_000 });

  // Publicar una foto: nada sale hasta aprobar.
  await owner.getByLabel('Texto', { exact: true }).fill('Abrimos el sábado');
  await owner.getByLabel('Foto (opcional)').setInputFiles({ name: 'cartel.png', mimeType: 'image/png', buffer: PNG });
  await owner.getByRole('button', { name: 'Enviar a aprobación' }).click();
  const waiting = owner.getByRole('region', { name: 'Por aprobar y programado' });
  await expect(waiting.getByAltText('Foto que se publicará')).toBeVisible();
  expect(meta.page.some((c) => c.path === '/444/photos')).toBe(false);
  await waiting.getByRole('button', { name: 'Aprobar' }).click();
  const posts = owner.getByRole('region', { name: 'Publicaciones' });
  const post = posts.getByRole('article', { name: 'Abrimos el sábado' });
  await expect(post).toBeVisible({ timeout: 10_000 });
  expect(meta.page.some((c) => c.path === '/444/photos')).toBe(true);

  // Programar: queda aprobada y a la espera de su hora.
  const tomorrow = new Date(Date.now() + 86_400_000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  await owner.getByLabel('Texto', { exact: true }).fill('Mañana hay sorteo');
  await owner.getByLabel('Programar para más tarde').check();
  await owner.getByLabel('Fecha y hora').fill(tomorrow);
  await owner.getByRole('button', { name: 'Enviar a aprobación' }).click();
  await waiting.getByRole('button', { name: 'Aprobar' }).click();
  await expect(waiting.getByRole('article')).toContainText('Aprobada, sale a su hora');
  await expect(waiting.getByRole('article')).toContainText('Se publicará');

  // Llega un comentario solo, y la respuesta también pasa por aprobación.
  const photo = meta.page.find((c) => c.path === '/444/photos')!;
  await pageWebhook(api, {
    feed: { item: 'comment', verb: 'add', post_id: `post-${photo.id}`, comment_id: `com-${unique}`, from: { id: '1', name: 'Luz' }, message: '¿A qué hora?', created_time: Math.floor(unique / 1000) },
  });
  await expect(post).toContainText('¿A qué hora?', { timeout: 10_000 });
  await post.getByRole('button', { name: 'Responder' }).click();
  await post.getByLabel('Respuesta pública').fill('A las diez');
  await post.getByRole('button', { name: 'Enviar a aprobación' }).click();
  await owner.screenshot({ path: info.outputPath('pagina.png'), fullPage: true });
  await waiting.getByRole('article', { name: /comentario de Luz/ }).getByRole('button', { name: 'Aprobar' }).click();
  await expect(post).toContainText('A las diez', { timeout: 10_000 });
  await post.getByRole('button', { name: 'Cambiar el texto' }).click();
  await expect(post.getByLabel('Texto nuevo')).toHaveValue('Abrimos el sábado');

  await owner.setViewportSize({ width: 390, height: 844 });
  await owner.goto('/marketing/pagina');
  await expect(owner.getByText('¿A qué hora?')).toBeVisible();
  expect(await owner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await owner.screenshot({ path: info.outputPath('pagina-movil.png'), fullPage: true });
});

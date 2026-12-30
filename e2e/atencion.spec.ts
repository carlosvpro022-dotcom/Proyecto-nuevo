// Fase 3 en un navegador real, con dos asesoras y una Meta simulada.
import { expect, test } from '@playwright/test';
import { FakeMeta, inbound, newCustomer, statusOf, text, webhook } from '../apps/server/test/meta.js';
import { createOwner, join } from './entrar.js';

const meta = new FakeMeta(4556);
test.beforeAll(() => meta.start());
test.afterAll(() => meta.stop());

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC', 'base64');

test('atender por WhatsApp entre dos personas', async ({ browser }, info) => {
  test.setTimeout(100_000);
  const { env } = info.config.metadata as { env: Record<string, string> };
  const api = env['API_URL']!;
  const unique = Date.now();
  const owner = await join(browser, createOwner(env, `jefa-${unique}@pruebas.local`, 'Jefa'), true);
  await owner.getByRole('link', { name: 'Configuración y seguridad' }).click();
  await owner.getByRole('textbox', { name: 'Nombre' }).last().fill('Marta');
  await owner.getByLabel('Correo').fill(`marta-${unique}@pruebas.local`);
  await owner.getByRole('button', { name: 'Invitar' }).click();
  const marta = await join(browser, await owner.getByTestId('enlace').innerText(), false);

  // La biblioteca se lee a petición.
  await owner.getByRole('link', { name: 'Atención y conversaciones' }).click();
  await owner.getByRole('link', { name: 'WhatsApp' }).click();
  await owner.getByRole('button', { name: 'Actualizar ahora' }).click();
  await expect(owner.getByText('+34 600 000 000')).toBeVisible({ timeout: 20_000 });
  await expect(owner.getByText('Taza')).toBeVisible();

  // Una regla que prepara borradores.
  await owner.getByRole('link', { name: 'Reglas' }).click();
  await owner.getByRole('button', { name: 'Nueva regla' }).click();
  await owner.getByLabel('Nombre de la regla').fill('Precios');
  await owner.getByLabel('Palabra clave', { exact: true }).fill('precio');
  await owner.getByLabel('Texto del borrador').fill('La taza cuesta 10 €.');
  await owner.getByRole('button', { name: 'Guardar regla' }).click();
  await expect(owner.getByRole('article', { name: 'Precios' })).toBeVisible();

  // Llega un mensaje sin teléfono y aparece solo, sin recargar.
  await marta.getByRole('link', { name: 'Atención y conversaciones' }).click();
  await expect(marta.getByText('No hay conversaciones que mostrar.')).toBeVisible();
  const customer = newCustomer('Carmen Ruiz', false);
  await webhook(api, inbound(customer, text('¿Qué precio tiene la taza?')).value);
  const row = marta.getByRole('button', { name: /Carmen Ruiz/ });
  await expect(row).toBeVisible({ timeout: 8_000 });
  await expect(row).toContainText('Borrador por aprobar');
  await row.click();
  const thread = marta.getByRole('log');
  await expect(thread).toContainText('¿Qué precio tiene la taza?');
  await expect(marta.getByText('Sin teléfono visible')).toBeVisible();

  // El borrador no ha salido. Al aprobarlo, sale y muestra su estado.
  expect(meta.messages).toHaveLength(0);
  await marta.getByRole('button', { name: 'Aprobar y enviar' }).click();
  await expect(thread.getByRole('article', { name: 'Mensaje de Marta' })).toContainText('La taza cuesta 10 €.');
  await expect.poll(() => meta.messages.length).toBe(1);
  await webhook(api, statusOf(meta.messages[0]!, 'read'));
  await expect(thread.getByText('Leído')).toBeAttached();

  // Dos personas a la vez: la segunda recibe el aviso antes de enviar.
  await owner.getByRole('link', { name: 'Conversaciones', exact: true }).click();
  await owner.getByRole('button', { name: /Carmen Ruiz/ }).click();
  await expect(owner.getByRole('log')).toContainText('La taza cuesta 10 €.');
  await owner.route('**/api/conversations/*/messages', (route) => (route.request().method() === 'GET' ? route.abort() : route.continue()));
  await marta.getByLabel('Escribe un mensaje').fill('Te la reservo');
  await marta.getByLabel('Escribe un mensaje').press('Enter');
  await expect(thread).toContainText('Te la reservo');
  await expect(marta.getByLabel('Escribe un mensaje')).toHaveValue('');
  await owner.getByLabel('Escribe un mensaje').fill('¿La quieres?');
  await owner.getByRole('button', { name: 'Enviar', exact: true }).click();
  await expect(owner.getByText('Marta acaba de responder.')).toBeVisible();
  await owner.getByRole('button', { name: 'No enviar' }).click();
  await owner.unroute('**/api/conversations/*/messages');

  // Responsable visible para todos.
  await marta.getByRole('button', { name: 'Me la quedo' }).click();
  await expect(owner.getByLabel('Responsable')).toHaveValue(/.+/);
  await expect(owner.getByRole('button', { name: /Carmen Ruiz/ })).toContainText('Marta');

  // Adjuntos: la foto se ve; el SVG con código solo se puede descargar.
  meta.media.set('foto', { mime: 'image/png', bytes: PNG });
  meta.media.set('malo', { mime: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>document.title="roto"</script></svg>') });
  await webhook(api, inbound(customer, { type: 'image', image: { id: 'foto', mime_type: 'image/png' } }).value);
  await webhook(api, inbound(customer, { type: 'document', document: { id: 'malo', mime_type: 'image/svg+xml', filename: 'dibujo.svg' } }).value);
  const photo = thread.getByAltText('Foto adjunta');
  await expect.poll(() => photo.evaluate((i: HTMLImageElement) => i.naturalWidth).catch(() => 0)).toBe(10);
  const [download] = await Promise.all([marta.waitForEvent('download'), thread.getByRole('link', { name: /dibujo\.svg/ }).click()]);
  expect(download.suggestedFilename()).toBe('dibujo.svg');

  // Enviar un archivo mayor que el límite por defecto del proxy, una plantilla y productos.
  await marta.getByLabel('Elegir archivo').setInputFiles({ name: 'tarifas.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(12 * 1024 * 1024, 'a') });
  await marta.getByLabel('Texto (opcional)').fill('Tarifas');
  await marta.getByRole('button', { name: 'Enviar archivo' }).click();
  await expect(thread.getByRole('link', { name: /tarifas\.pdf/ })).toBeVisible();
  await expect.poll(() => meta.uploads.at(-1)?.length ?? 0).toBeGreaterThan(12 * 1024 * 1024);
  await marta.getByRole('button', { name: 'Plantilla' }).click();
  await marta.getByRole('button', { name: /bienvenida/ }).click();
  await marta.getByLabel('Texto: hueco 1').fill('Carmen');
  await marta.getByLabel('Texto: hueco 2').fill('42');
  await marta.getByRole('button', { name: 'Enviar plantilla' }).click();
  await expect(thread).toContainText('Hola Carmen, tu pedido 42 está listo.');
  await marta.getByRole('button', { name: 'Productos' }).click();
  await marta.getByRole('checkbox', { name: /Taza/ }).check();
  await marta.getByRole('button', { name: 'Enviar producto' }).click();
  await expect(thread).toContainText('Productos');
  await expect.poll(() => meta.messages.length).toBe(5);

  // Ficha, bloqueo y consola limpia.
  await marta.getByRole('button', { name: 'Ficha' }).click();
  await marta.getByLabel('Notas internas').fill('Prefiere por la tarde');
  await marta.getByRole('button', { name: 'Guardar' }).click();
  await expect(marta.getByText('Guardado')).toBeVisible();
  await marta.getByRole('checkbox', { name: 'Nuevo cliente' }).check();
  await marta.screenshot({ path: info.outputPath('ficha.png') });
  await marta.keyboard.press('Escape');
  await expect(marta.getByRole('dialog')).toHaveCount(0);
  await expect(marta.getByRole('button', { name: /Carmen Ruiz/ })).toContainText('Nuevo cliente');
  await marta.screenshot({ path: info.outputPath('conversacion.png') });

  marta.on('dialog', (d) => void d.accept());
  await marta.getByRole('button', { name: 'Ficha' }).click();
  await marta.getByRole('button', { name: 'Bloquear' }).click();
  await expect(marta.getByRole('button', { name: 'Desbloquear' })).toBeVisible();
  await marta.keyboard.press('Escape');
  await expect(marta.getByText('Contacto bloqueado: no se le puede escribir.')).toBeVisible();

  for (const name of ['Contactos', 'Reglas', 'WhatsApp'] as const) {
    await owner.getByRole('link', { name }).click();
    await expect(owner.getByRole('heading', { level: 1 })).toBeVisible();
    await owner.waitForTimeout(400);
    await owner.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
  }
  await owner.setViewportSize({ width: 390, height: 844 });
  for (const path of ['/atencion/contactos', '/atencion', '/atencion/whatsapp']) {
    await owner.goto(path);
    await expect(owner.getByRole('link', { name: 'Conversaciones', exact: true })).toBeVisible();
    expect(await owner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  }
  await owner.goto('/atencion');
  await owner.getByRole('button', { name: /Carmen Ruiz/ }).click();
  await expect(owner.getByRole('log')).toContainText('Te la reservo');
  await expect(owner.getByText('Contacto bloqueado: no se le puede escribir.')).toBeInViewport();
  await owner.screenshot({ path: info.outputPath('movil.png') });
});

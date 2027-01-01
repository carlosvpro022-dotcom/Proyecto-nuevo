// Fase 8 en un navegador real: cada cifra del panel lleva a su detalle, y el detalle dice lo mismo.
import { expect, test, type Page } from '@playwright/test';
import { FakeMeta, inbound, newCustomer, text, webhook } from '../apps/server/test/meta.js';
import { createOwner, join } from './entrar.js';

const meta = new FakeMeta(4556);
test.beforeAll(() => meta.start());
test.afterAll(() => meta.stop());

const tile = (page: Page, label: string) => page.getByRole('link', { name: new RegExp(`^${label}`) });

test('panel general: cifras, detalle, permisos y teléfono', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const { env } = info.config.metadata as { env: Record<string, string> };
  const api = env['API_URL']!;
  const unique = Date.now();
  const shot = (page: Page, name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
  const owner = await join(browser, createOwner(env, `duena-panel-${unique}@pruebas.local`, 'Dueña'), true);
  await owner.getByRole('link', { name: 'Configuración y seguridad' }).click();
  await owner.getByLabel('Zona horaria').selectOption('America/Bogota');
  await owner.getByLabel('País').fill('CO');
  await owner.getByLabel('Moneda').fill('COP');
  await owner.getByRole('textbox', { name: 'Nombre' }).first().fill('Negocio de prueba');
  await owner.getByRole('button', { name: 'Guardar' }).first().click();
  await expect(owner.getByText('Guardado')).toBeVisible();
  await owner.getByRole('textbox', { name: 'Nombre' }).last().fill('Asesora panel');
  await owner.getByLabel('Correo').fill(`asesora-panel-${unique}@pruebas.local`);
  await owner.getByRole('button', { name: 'Invitar' }).click();
  const agent = await join(browser, await owner.getByTestId('enlace').innerText(), false);

  // Dos clientes escriben; uno recibe respuesta y compra.
  const [name, other] = [`Lucía ${unique}`, `Pedro ${unique}`];
  const customer = newCustomer(name);
  await webhook(api, inbound(customer, text('Buenas, quiero información')).value);
  await webhook(api, inbound(newCustomer(other), text('¿Hay alguien?')).value);
  await expect(tile(agent, 'Esperan respuesta')).toContainText('La primera, hace', { timeout: 15_000 });
  await tile(agent, 'Sin leer').click();
  await expect(agent.getByRole('button', { name: 'Sin leer' })).toHaveAttribute('aria-pressed', 'true');
  await agent.getByRole('button', { name: new RegExp(name) }).click();
  await agent.getByRole('button', { name: 'Me la quedo' }).click();
  await agent.getByPlaceholder(/mensaje/i).fill('Claro, te cuento');
  await agent.getByRole('button', { name: 'Enviar', exact: true }).click();
  await expect.poll(() => meta.messages.length).toBeGreaterThan(0);
  await agent.getByRole('button', { name: 'Crear oportunidad' }).click();
  await agent.getByRole('link', { name: 'Oportunidad: Nuevo' }).click();
  const dialog = agent.getByRole('dialog', { name });
  await dialog.getByRole('button', { name: 'Registrar venta' }).click();
  await dialog.getByLabel('Producto o servicio').fill('Asesoría');
  await dialog.getByLabel(/^Precio/).fill('800.000');
  await dialog.getByRole('button', { name: 'Registrar venta' }).click();
  await expect(dialog).toContainText('Ganada');
  await agent.keyboard.press('Escape');

  // La asesora ve lo suyo y nada del gasto.
  await agent.getByRole('link', { name: 'Dashboard general' }).click();
  await expect(tile(agent, 'Vendido')).toContainText('800.000');
  await expect(agent.getByRole('heading', { name: 'Publicidad' })).toHaveCount(0);
  await expect(agent.getByRole('heading', { name: 'Avisos del sistema' })).toHaveCount(0);
  await tile(agent, 'Vendido').click();
  await expect(agent.getByText('1 venta').locator('..')).toContainText('800.000');
  await expect(agent.getByRole('listitem').filter({ hasText: name })).toBeVisible();
  await agent.goBack();

  // De la cifra a la conversación.
  await tile(agent, 'Respuestas').click();
  await expect(agent.getByRole('heading', { name: 'Tiempos de respuesta' })).toBeVisible();
  await expect(agent.getByRole('listitem').filter({ hasText: name })).toContainText('Asesora panel');
  await shot(agent, 'tiempos');
  await agent.getByRole('link', { name: other }).click();
  await expect(agent.getByText('¿Hay alguien?').last()).toBeVisible();

  await agent.getByRole('button', { name: 'Crear oportunidad' }).click();
  await expect(agent.getByRole('link', { name: 'Oportunidad: Nuevo' })).toBeVisible();

  // La propietaria ve todo, cambia el periodo y cada cifra lleva sus fechas.
  // El gasto se lee de Meta: se espera a esta cifra, porque otro recorrido pudo dejar la suya.
  const spent = '45.200';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
  meta.ads.spend = [{ ad_id: '990001', campaign_id: '990002', date_start: today, spend: '45200', impressions: '900', clicks: '12', chats: 0 }];
  await owner.getByRole('link', { name: 'Atención y conversaciones' }).click();
  await owner.getByRole('link', { name: 'WhatsApp', exact: true }).click();
  await owner.getByRole('button', { name: 'Actualizar ahora' }).click();
  await owner.getByRole('link', { name: 'Dashboard general' }).click();
  await expect(tile(owner, 'Gastado').first()).toContainText(spent, { timeout: 60_000 });
  await expect(owner.getByRole('heading', { name: 'Avisos del sistema' })).toBeVisible();
  await expect(owner.getByText('Todavía no hay ninguna copia de seguridad')).toBeVisible();
  await owner.getByRole('button', { name: '7 días' }).click();
  await expect(owner.getByRole('heading', { name: 'En los últimos 7 días' })).toBeVisible();
  await expect(tile(owner, 'Gastado').first()).toContainText(spent);
  await shot(owner, 'panel');
  await tile(owner, 'Gastado').first().click();
  await expect(owner).toHaveURL(/resultados\?desde=\d{4}-\d\d-\d\d&hasta=\d{4}-\d\d-\d\d/);
  await expect(owner.getByText('Gastado', { exact: true }).locator('..')).toContainText(spent);
  await owner.goBack();
  await expect(owner.getByRole('button', { name: '7 días' })).toHaveAttribute('aria-pressed', 'true');

  for (const [page, path] of [[owner, '/panel'], [owner, '/panel/tiempos'], [agent, '/crm/ventas?desde=2026-12-01&hasta=2026-12-31']] as const) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle').catch(() => {});
    expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(390);
  }
  await owner.goto('/panel');
  await expect(tile(owner, 'Por aprobar')).toBeVisible();
  await shot(owner, 'movil');
});

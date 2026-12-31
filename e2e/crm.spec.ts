// Fase 5 en un navegador real: oportunidad, embudo, tareas, ventas, permisos, importación y borrado. Meta, simulada.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { FakeMeta, inbound, newCustomer, text, webhook } from '../apps/server/test/meta.js';
import { createOwner, join } from './entrar.js';

const meta = new FakeMeta(4556);
test.beforeAll(() => meta.start());
test.afterAll(() => meta.stop());

const go = (page: Page, tab: string, area = 'CRM y ventas') =>
  page.getByRole('navigation', { name: area }).getByRole('link', { name: tab, exact: true }).click();

test('CRM y ventas, de la conversación a la venta y al borrado', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const { env } = info.config.metadata as { env: Record<string, string> };
  const api = env['API_URL']!;
  const unique = Date.now();
  const shot = (page: Page, name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
  const owner = await join(browser, createOwner(env, `duena-crm-${unique}@pruebas.local`, 'Dueña'), true);
  await owner.getByRole('link', { name: 'Configuración y seguridad' }).click();
  await owner.getByLabel('Zona horaria').selectOption('America/Bogota');
  await owner.getByLabel('País').fill('CO');
  await owner.getByLabel('Moneda').fill('COP');
  await owner.getByRole('textbox', { name: 'Nombre' }).first().fill('Negocio de prueba');
  await owner.getByRole('button', { name: 'Guardar' }).first().click();
  await expect(owner.getByText('Guardado')).toBeVisible();
  await owner.getByRole('textbox', { name: 'Nombre' }).last().fill('Asesora CRM');
  await owner.getByLabel('Correo').fill(`asesora-crm-${unique}@pruebas.local`);
  await owner.getByRole('button', { name: 'Invitar' }).click();
  const agent = await join(browser, await owner.getByTestId('enlace').innerText(), false);

  // El propietario prepara el catálogo y añade una etapa.
  await owner.getByRole('link', { name: 'CRM y ventas' }).click();
  await go(owner, 'Productos y etapas');
  const product = owner.getByRole('form', { name: 'producto nuevo' });
  await product.getByLabel('Nombre').fill(`Asesoría ${unique}`);
  await product.getByLabel('Precio (COP)').fill('1.500.000');
  await product.getByRole('button', { name: 'Añadir' }).click();
  await expect(owner.getByRole('form', { name: `Asesoría ${unique}` })).toContainText('1.500.000');
  await owner.getByRole('button', { name: 'Añadir etapa' }).click();
  const stage = `Estudio ${unique}`;
  await owner.getByLabel(/^Etapa \d+$/).last().fill(stage);
  await owner.getByRole('button', { name: `Subir ${stage}` }).click();
  await owner.getByRole('button', { name: 'Guardar etapas' }).click();
  await expect(owner.getByLabel(/^Etapa \d+$/).last()).not.toHaveValue(stage);
  await shot(owner, 'ajustes');

  // Una conversación pasa a ser oportunidad con un clic.
  const name = `Rosa ${unique}`;
  const customer = newCustomer(name);
  await webhook(api, inbound(customer, text('Quiero una asesoría')).value);
  await agent.getByRole('link', { name: 'Atención y conversaciones' }).click();
  await agent.getByRole('button', { name: new RegExp(name) }).click();
  await agent.getByRole('button', { name: 'Me la quedo' }).click();
  await agent.getByRole('button', { name: 'Crear oportunidad' }).click();
  await agent.getByRole('link', { name: 'Oportunidad: Nuevo' }).click();
  const dialog = agent.getByRole('dialog', { name });
  await expect(dialog).toContainText('Abierta');
  await dialog.getByLabel('Valor estimado (COP)').fill('1.500.000');
  await dialog.getByLabel('Origen').selectOption('recomendacion');
  await dialog.getByRole('button', { name: 'Guardar' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: 'Guardado' })).toBeVisible();

  // Una tarea ya vencida avisa en cualquier pantalla.
  const past = new Date(Date.now() - 3_600_000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  await dialog.getByLabel('Tarea', { exact: true }).fill('Llamar a Rosa');
  await dialog.getByLabel('Para cuándo').fill(past);
  await dialog.getByRole('button', { name: 'Añadir' }).click();
  await expect(dialog.getByRole('region', { name: 'Tareas' })).toContainText('Vencida');
  await dialog.evaluate((el) => (el.scrollTop = 0));
  await shot(agent, 'oportunidad');
  await agent.keyboard.press('Escape');
  await expect(agent.getByText('Tienes una tarea vencida')).toBeVisible();
  await expect(owner.getByText('Tienes una tarea vencida')).toHaveCount(0);

  // Se mueve por el embudo y se vende.
  await agent.getByLabel(`Etapa de ${name}`).selectOption({ label: stage });
  await expect(agent.getByRole('region', { name: stage })).toContainText('1.500.000');
  await shot(agent, 'embudo');
  await agent.getByRole('button', { name }).click();
  await expect(dialog.getByRole('region', { name: 'Historial' })).toContainText(stage);
  await dialog.getByRole('button', { name: 'Registrar venta' }).click();
  await dialog.getByLabel('Del catálogo').selectOption({ label: `Asesoría ${unique}` });
  await dialog.getByLabel('Cantidad').fill('2');
  await expect(dialog.getByText('Total:')).toContainText('3.000.000');
  await expect(dialog.getByLabel('Origen')).toHaveValue('recomendacion');
  await shot(agent, 'venta');
  await dialog.getByRole('button', { name: 'Registrar venta' }).click();
  await expect(dialog).toContainText('Ganada');
  await agent.keyboard.press('Escape');
  await go(agent, 'Tareas');
  await agent.getByRole('button', { name: 'Marcar como hecha Llamar a Rosa' }).click();
  await expect(agent.getByText('Tienes una tarea vencida')).toHaveCount(0);
  await go(agent, 'Ventas');
  const sale = agent.getByRole('listitem').filter({ hasText: name });
  await expect(sale).toContainText('3.000.000');
  await expect(sale).toContainText('Origen: Recomendación');
  await expect(sale.getByRole('button', { name: 'Anular' })).toHaveCount(0);
  await shot(agent, 'ventas');

  // Permiso, baja escrita por el cliente y aviso en la conversación.
  await agent.getByRole('link', { name: 'Atención y conversaciones' }).click();
  await agent.getByRole('button', { name: new RegExp(name) }).click();
  await agent.getByRole('button', { name: 'Ficha' }).click();
  await agent.getByRole('button', { name: 'Anotar permiso' }).click();
  await agent.getByLabel('¿Cómo y cuándo dio su permiso?').fill('Lo pidió por teléfono');
  await agent.getByRole('button', { name: 'Guardar permiso' }).click();
  await expect(agent.getByRole('region', { name: 'Promociones' })).toContainText('dio su permiso');
  await expect(agent.getByRole('button', { name: 'Borrar sus datos' })).toHaveCount(0);
  await webhook(api, inbound(customer, text('BAJA')).value);
  await expect(agent.getByRole('region', { name: 'Promociones' })).toContainText('se dio de baja', { timeout: 10_000 });
  await shot(agent, 'ficha');
  await agent.keyboard.press('Escape');
  await expect(agent.getByText('Baja de promociones')).toBeVisible();

  // Importar: primero se comprueba, después se aplica.
  await owner.getByRole('link', { name: 'Atención y conversaciones' }).click();
  await go(owner, 'Contactos', 'Atención');
  await owner.getByRole('button', { name: 'Importar' }).click();
  const phone = `3${String(unique).slice(-9)}`;
  await owner.getByLabel('Archivo CSV').setInputFiles({
    name: 'contactos.csv', mimeType: 'text/csv', buffer: Buffer.from(`Nombre;Teléfono\nImportada ${unique};${phone}\nMal;12\n`, 'latin1'),
  });
  await owner.getByRole('button', { name: 'Comprobar' }).click();
  await expect(owner.getByRole('dialog')).toContainText('Línea 3: El teléfono no es válido');
  await shot(owner, 'importar');
  await owner.getByRole('button', { name: 'Importar 1' }).click();
  await expect(owner.getByRole('dialog')).toContainText('Importados: 1');
  await owner.keyboard.press('Escape');
  await expect(owner.getByText(`+57${phone}`)).toBeVisible();

  // Copia de los datos y borrado.
  await owner.getByLabel('Buscar').fill(name);
  await expect(owner.getByRole('button', { name: 'Ficha' })).toHaveCount(1);
  await owner.getByRole('button', { name: 'Ficha' }).click();
  const [download] = await Promise.all([owner.waitForEvent('download'), owner.getByRole('button', { name: 'Descargar sus datos' }).click()]);
  expect(readFileSync(await download.path()).includes('Quiero una asesoría')).toBe(true);
  await owner.getByRole('button', { name: 'Borrar sus datos' }).click();
  await owner.getByLabel('Escribe BORRAR para confirmar').fill('no');
  await owner.getByRole('button', { name: 'Borrar para siempre' }).click();
  await expect(owner.getByRole('dialog').getByRole('alert')).toContainText('Escribe BORRAR');
  await shot(owner, 'borrar');
  await owner.getByLabel('Escribe BORRAR para confirmar').fill('BORRAR');
  await owner.getByRole('button', { name: 'Borrar para siempre' }).click();
  await expect(owner.getByText('No hay contactos que mostrar.')).toBeVisible();
  await owner.getByRole('link', { name: 'CRM y ventas' }).click();
  await go(owner, 'Ventas');
  await expect(owner.getByRole('listitem').filter({ hasText: 'Contacto borrado' }).first()).toBeVisible();

  // En un teléfono nada se sale de la pantalla.
  await agent.setViewportSize({ width: 390, height: 844 });
  for (const path of ['/crm', '/crm/tareas', '/crm/ventas', '/atencion/contactos']) {
    await agent.goto(path);
    await expect(agent.getByRole('heading', { level: 1 })).toBeVisible();
    await agent.waitForLoadState('networkidle').catch(() => {});
    expect(await agent.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(390);
  }
  await owner.setViewportSize({ width: 390, height: 844 });
  await owner.goto('/crm/ajustes');
  await expect(owner.getByLabel('Etapa 1')).toBeVisible();
  expect(await owner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await shot(owner, 'movil');
});

// Fase 2 en un navegador real: instalar, entrar, aprobar y detener.
import { execFileSync } from 'node:child_process';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { totp } from '../apps/server/test/totp.js';

const PASSWORD = 'una-contraseña-larga';
const unique = Date.now();

async function join(browser: Browser, link: string, withMfa: boolean): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && /Content Security|hydrat/i.test(m.text()) && problems.push(m.text()));
  await page.goto(link);
  await page.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Repite la contraseña').fill(PASSWORD);
  expect(page.url()).not.toContain('clave=');
  await page.getByRole('button', { name: 'Guardar y continuar' }).click();
  if (withMfa) {
    await page.getByText('No puedo escanearlo').click();
    const secret = await page.getByTestId('clave-totp').innerText();
    await page.getByLabel('Código de 6 cifras').fill(totp(secret));
    await page.getByRole('button', { name: 'Comprobar' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Aprobaciones', level: 1 })).toBeVisible();
  expect(problems).toEqual([]);
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length + document.cookie.length)).toBe(0);
  return page;
}

async function propose(page: Page, summary: string, kind = 'Mensaje (simulado)', amount?: string) {
  await page.getByRole('button', { name: 'Nueva propuesta de prueba' }).click();
  await page.getByLabel('Tipo').selectOption({ label: kind });
  await page.getByLabel('Resumen').fill(summary);
  await page.getByLabel('Contenido').fill(`Texto de ${summary}`);
  if (amount) {
    await page.getByLabel('Gasto máximo').fill(amount);
    await page.getByLabel('Moneda').fill('eur');
  }
  await page.getByRole('button', { name: 'Enviar a aprobación' }).click();
  await expect(page.getByRole('article', { name: summary })).toContainText('Pendiente');
}

test('instalar, invitar, aprobar y detener', async ({ browser }, info) => {
  const { env } = info.config.metadata as { env: Record<string, string> };
  const output = execFileSync('node', ['apps/server/dist/cli/create-owner.js', `duena-${unique}@pruebas.local`, 'Dueña'], { env, encoding: 'utf8' });
  const owner = await join(browser, /http\S+/.exec(output)![0], true);

  // Invita a un asesor, que entra sin doble factor y no ve la gestión de personas.
  await owner.getByRole('link', { name: 'Configuración y seguridad' }).click();
  await owner.getByRole('textbox', { name: 'Nombre' }).last().fill('Asesora');
  await owner.getByLabel('Correo').fill(`asesora-${unique}@pruebas.local`);
  await owner.getByRole('button', { name: 'Invitar' }).click();
  const agent = await join(browser, await owner.getByTestId('enlace').innerText(), false);
  await agent.getByRole('link', { name: 'Configuración y seguridad' }).click();
  await expect(agent.getByRole('heading', { name: 'Negocio' })).toBeVisible();
  await expect(agent.getByRole('heading', { name: 'Personas' })).toHaveCount(0);
  await expect(agent.getByRole('button', { name: 'Detener todas las salidas' })).toHaveCount(0);
  await agent.getByRole('link', { name: 'Aprobaciones' }).click();

  // La asesora aprueba su mensaje y sale.
  await propose(agent, 'Saludo');
  const greeting = agent.getByRole('article', { name: 'Saludo' });
  await greeting.getByRole('button', { name: 'Aprobar' }).click();
  await expect(greeting).toContainText('Hecha', { timeout: 15_000 });
  await expect(greeting).toContainText('simulado-');

  // Un gasto solo lo aprueba la propietaria, y ve el importe en el botón.
  await propose(agent, 'Campaña', 'Anuncio con gasto (simulado)', '50');
  await expect(agent.getByRole('article', { name: 'Campaña' }).getByRole('button', { name: /Aprobar/ })).toHaveCount(0);
  await owner.getByRole('link', { name: 'Aprobaciones' }).click();
  const campaign = owner.getByRole('article', { name: 'Campaña' });
  await campaign.getByRole('button', { name: /Aprobar gasto de hasta 50,00\s€/ }).click();
  await expect(campaign).toContainText('Hecha', { timeout: 15_000 });

  // Parada de emergencia: la asesora la ve y no puede aprobar.
  await propose(agent, 'Frenado');
  await owner.getByRole('link', { name: 'Configuración y seguridad' }).click();
  await owner.getByLabel('Motivo').fill('Simulacro');
  await owner.getByRole('button', { name: 'Detener todas las salidas' }).click();
  await expect(owner.getByText('activa, no sale nada')).toBeVisible();
  const stopped = agent.getByRole('article', { name: 'Frenado' });
  await stopped.getByRole('button', { name: 'Aprobar' }).click();
  await expect(stopped.getByRole('alert')).toContainText('parada de emergencia');
  await expect(agent.getByText('Parada de emergencia activa.')).toBeVisible({ timeout: 15_000 });

  // Al salir, la sesión termina.
  await agent.getByRole('button', { name: 'Salir' }).click();
  await expect(agent.getByLabel('Contraseña')).toBeVisible();
  await agent.goto('/aprobaciones');
  await expect(agent.getByLabel('Contraseña')).toBeVisible();

  await owner.getByRole('button', { name: 'Ver registro' }).click();
  await expect(owner.getByRole('cell', { name: 'parada.activada' })).toBeVisible();
  await owner.screenshot({ path: info.outputPath('configuracion.png'), fullPage: true });
  await owner.getByRole('link', { name: 'Aprobaciones' }).click();
  await expect(owner.getByRole('article', { name: 'Frenado' })).toBeVisible();
  await owner.screenshot({ path: info.outputPath('aprobaciones.png'), fullPage: true });
  await owner.setViewportSize({ width: 390, height: 844 });
  expect(await owner.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await owner.screenshot({ path: info.outputPath('movil.png') });
});

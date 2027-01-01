import { execFileSync } from 'node:child_process';
import { expect, type Browser, type Page } from '@playwright/test';
import { totp } from '../apps/server/test/totp.js';

const PASSWORD = 'una-contraseña-larga';

export async function join(browser: Browser, link: string, withMfa: boolean): Promise<Page> {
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
  await expect(page.getByRole('heading', { name: 'Dashboard general', level: 1 })).toBeVisible();
  expect(problems).toEqual([]);
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length + document.cookie.length)).toBe(0);
  return page;
}

export function createOwner(env: Record<string, string>, email: string, name: string): string {
  const output = execFileSync('node', ['apps/server/dist/cli/create-owner.js', email, name], { env, encoding: 'utf8' });
  return /http\S+/.exec(output)![0];
}

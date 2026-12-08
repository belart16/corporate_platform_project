import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

test('EN-008 боковая навигация, состояния и доступность на узком экране', async ({ page }) => {
  const credentials = parseEnv(readFileSync('.env.integration', 'utf8'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Корпоративная платформа' })).toBeVisible();
  await page.getByLabel('Тестовая почта').fill('person-c@example.test');
  await page.getByLabel('Пароль').fill(credentials.E00_PERSON_C_PASSWORD);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();

  const nav = page.getByRole('navigation', { name: 'Разделы' });
  const main = page.getByRole('main');
  const chat = nav.getByRole('button', { name: 'Чаты', exact: true });
  await expect(chat).toHaveAttribute('aria-current', 'page');
  const sidebar = await nav.boundingBox();
  const content = await main.boundingBox();
  expect(sidebar!.x + sidebar!.width).toBeLessThanOrEqual(content!.x);
  await expect(nav.getByRole('button', { name: 'Сотрудники' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Свернуть меню' }).click();
  await expect(page.getByRole('button', { name: 'Развернуть меню' })).toBeVisible();
  await expect(chat).toHaveAttribute('aria-current', 'page');
  await expect.poll(async () => (await nav.boundingBox())!.width).toBeLessThan(sidebar!.width);
  await page.getByRole('button', { name: 'Развернуть меню' }).press('Enter');
  await expect(page.getByRole('button', { name: 'Свернуть меню' })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = page.getByRole('button', { name: 'Открыть меню' });
  await trigger.click();
  const drawer = page.getByRole('dialog', { name: 'Разделы платформы' });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await drawer.getByRole('button', { name: 'Входящая почта' }).click();
  await expect(drawer).toHaveCount(0);
  await expect(main.getByRole('heading', { name: 'Входящая почта' })).toHaveClass('sr-only');
  await expect(main.getByText('Нет доступных писем.')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

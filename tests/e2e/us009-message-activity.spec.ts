import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

test('US-009 реакции видны собеседникам, избранное личное и доступно на узком экране', async ({ browser, baseURL }, testInfo) => {
  const origin = new URL(baseURL!).origin;
  test.skip(!['localhost', '127.0.0.1'].includes(new URL(origin).hostname), 'Требуется синтетический контур corp-e00.');
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const contexts = await Promise.all(['A', 'B', 'C'].map(() => browser.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } })));
  try {
    const [, recipient] = await Promise.all(contexts.map(async (context, index) => {
      const suffix = ['A', 'B', 'C'][index];
      const login = await context.request.post('/api/v1/auth/login', { data: {
        email: `person-${suffix.toLowerCase()}@example.test`, password: env[`E00_PERSON_${suffix}_PASSWORD`]
      } });
      expect(login.status()).toBe(201);
      return (await login.json()).id as string;
    }));
    const [a, b, outsider] = contexts;
    const content = `Реакция и личная закладка ${randomUUID()}`;
    const sent = await a.request.post('/api/v1/messages', { data: { recipientId: recipient, content } });
    expect(sent.status()).toBe(201);
    const { id } = await sent.json();
    const path = `/api/v1/messages/${id}/activity`;
    const direct = (context: typeof a) => context.request.get(`/api/v1/messages/${id}`).then(response => response.json());
    expect((await outsider.request.post(path, { data: { selection: 'starred', selected: true } })).status()).toBe(404);
    expect((await outsider.request.post(path, { data: { selection: '1f44d', selected: true } })).status()).toBe(404);
    const deniedBatch = await outsider.request.get(`/api/v1/chat/message-activity?ids=${id}`);
    expect(await deniedBatch.json()).toEqual([]);

    const first = await a.newPage();
    const second = await b.newPage();
    await Promise.all([first.goto('/'), second.goto('/')]);
    await first.getByRole('button', { name: 'Личная беседа: Исполнитель', exact: true }).click();
    await second.getByRole('button', { name: 'Личная беседа: Назначающий', exact: true }).click();
    const message = (page: typeof first) => page.locator(`[data-message-id="${id}"]`);
    const action = message(second).locator('.message-bubble');
    await action.press('Shift+F10');
    const menu = second.getByRole('menu', { name: 'Действия с сообщением' });
    await expect(menu.getByRole('menuitemcheckbox', { name: 'Палец вверх' })).toBeFocused();
    await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(11);
    await expect(menu.getByRole('menuitemcheckbox', { name: /Праздник|Смотрю/ })).toHaveCount(0);
    await second.keyboard.press('Escape');
    await expect(action).toBeFocused();
    let injected = false;
    await second.route(`**${path}`, async route => {
      if (injected) return route.continue();
      injected = true;
      return route.fulfill({ status: 503, json: { message: 'Синтетический отказ' } });
    });
    await action.click({ button: 'right' });
    await menu.getByRole('menuitemcheckbox', { name: 'Палец вверх' }).click();
    await expect(message(second).getByRole('alert')).toHaveText('Не удалось сохранить действие.');
    expect((await direct(b)).reactions).toEqual([]);
    await message(second).getByRole('button', { name: 'Повторить', exact: true }).click();
    await expect(message(second)).toContainText('Палец вверх, 1, ваша реакция');
    await expect(message(first)).toContainText('Палец вверх, 1');
    expect((await direct(a)).reactions).toEqual([{ code: '1f44d', count: 1, selected: false }]);
    expect((await b.request.post(path, { data: { selection: '1f44d', selected: true } })).status()).toBe(201);
    expect((await direct(b)).reactions).toEqual([{ code: '1f44d', count: 1, selected: true }]);
    await message(first).getByRole('button', { name: 'Палец вверх, 1', exact: true }).click();
    await expect(message(second).getByRole('button', { name: 'Палец вверх, 2', exact: true, pressed: true })).toBeVisible();
    await message(first).getByRole('button', { name: 'Палец вверх, 2', exact: true, pressed: true }).click();

    await action.click({ button: 'right' });
    await menu.getByRole('menuitem', { name: 'В избранное', exact: true }).click();
    await expect(message(second)).toContainText('В избранном');
    await second.setViewportSize({ width: 1440, height: 900 });
    await action.click({ button: 'right' });
    await expect(menu.getByRole('menuitemcheckbox', { name: 'Палец вверх', checked: true })).toBeVisible();
    await second.screenshot({ path: testInfo.outputPath('desktop-reactions.png') });
    await second.keyboard.press('Escape');
    expect((await direct(a)).starred).toBe(false);
    const favorites = `/api/v1/messages?starred=true&${new URLSearchParams({ q: content })}`;
    expect((await (await b.request.get(favorites)).json()).map((item: { id: number }) => item.id)).toEqual([id]);
    expect(await (await a.request.get(favorites)).json()).toEqual([]);

    await second.setViewportSize({ width: 390, height: 844 });
    await second.getByRole('button', { name: 'Назад к списку чатов' }).click();
    await second.getByRole('button', { name: 'Избранное', exact: true }).click();
    const saved = second.getByRole('region', { name: 'Избранное', exact: true });
    const search = saved.getByRole('searchbox', { name: 'Поиск в избранном' });
    await expect(search).toHaveCount(0);
    await saved.getByRole('button', { name: 'Поиск в избранном', exact: true }).click();
    await expect(search).toBeFocused();
    await search.fill(content);
    await search.press('Enter');
    await expect(saved.getByRole('button', { name: 'Открыть сообщение', exact: true })).toBeVisible();
    await second.screenshot({ path: testInfo.outputPath('mobile-favorites.png') });
    await saved.getByRole('button', { name: 'Открыть сообщение', exact: true }).click();
    await expect(message(second)).toBeInViewport();
    await expect(second.getByRole('textbox', { name: 'Сообщение', exact: true })).toBeVisible();
    expect(await second.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

    await b.setOffline(true);
    await expect(second.getByText('Восстанавливаем соединение…', { exact: true })).toBeVisible();
    expect((await a.request.post(path, { data: { selection: '2764', selected: true } })).status()).toBe(201);
    await b.setOffline(false);
    await expect(message(second)).toContainText('Сердце, 1');
    await action.click({ button: 'right' });
    await menu.getByRole('menuitemcheckbox', { name: 'Палец вверх', checked: true }).click();
    await expect(message(first)).not.toContainText('Палец вверх');
    await expect(message(second)).not.toContainText('Палец вверх');
    await expect(message(second)).toContainText('В избранном');
    await action.click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Убрать из избранного', exact: true })).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Убрать из избранного', exact: true }).click();
    await expect(message(second)).not.toContainText('В избранном');
    expect(await (await b.request.get(favorites)).json()).toEqual([]);

    const short = await a.request.post('/api/v1/messages', { data: { recipientId: recipient, content: '👍❤️👌' } });
    expect(short.status()).toBe(201);
    const { id: shortId } = await short.json();
    for (const selection of ['1f44c', '1f525', '2705', '1f60a', '1f609', '1f62d', '1f605', '1f979', '1f607']) {
      expect((await a.request.post(`/api/v1/messages/${shortId}/activity`, { data: { selection, selected: true } })).status()).toBe(201);
    }
    await second.reload();
    const chips = second.locator(`[data-message-id="${shortId}"] .message-reaction`);
    await expect(chips).toHaveCount(9);
    const rows = await chips.evaluateAll(items => {
      const positions = new Map<number, number>();
      for (const item of items) {
        const top = item.getBoundingClientRect().top;
        positions.set(top, (positions.get(top) ?? 0) + 1);
      }
      return [...positions.values()];
    });
    expect(rows.length).toBeGreaterThan(1);
    expect(Math.max(...rows)).toBeLessThanOrEqual(4);
    await expect(second.getByText('Сохраняем…', { exact: true })).toHaveCount(0);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

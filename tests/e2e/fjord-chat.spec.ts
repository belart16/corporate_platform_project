import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

test('EN-008 «Фьорд»: вкладки чатов, закрепление, черновик и возврат на мобильном', async ({ browser, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Требуется синтетический контур corp-e00.');
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const contexts = await Promise.all(['A', 'B', 'C'].map(() => browser.newContext({
    baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin }, viewport: { width: 1440, height: 900 }
  })));
  try {
    const [a, b, c] = await Promise.all(contexts.map(async (context, index) => {
      const letter = ['A', 'B', 'C'][index];
      const response = await context.request.post('/api/v1/auth/login', { data: {
        email: `person-${letter.toLowerCase()}@example.test`, password: env[`E00_PERSON_${letter}_PASSWORD`]
      } });
      expect(response.status()).toBe(201);
      return (await response.json()).id as string;
    }));
    const send = async (recipientIds: string[], content: string) => {
      const response = await contexts[0].request.post('/api/v1/messages', { data: { recipientIds, content } });
      expect(response.status()).toBe(201);
      return (await response.json()).id as number;
    };
    const token = randomUUID();
    const personal = await send([b], 'Личное ' + token);
    const group = await send([b, c], 'Групповое ' + token);
    const page = await contexts[1].newPage();
    await page.goto('/');
    const dialogs = page.getByRole('complementary', { name: 'Диалоги' });
    const tabs = dialogs.getByRole('group', { name: 'Тип чата' });
    const active = page.getByRole('region', { name: 'История сообщений' });
    const personalRow = dialogs.getByRole('button', { name: 'Личная беседа: Назначающий', exact: true });
    const groupRow = dialogs.getByRole('button', { name: /^Группа: .*Назначающий/ }).filter({ hasText: token });
    await expect(active).toHaveText('Выберите чат');
    await expect(groupRow).toBeVisible();
    await expect(personalRow).toContainText('Личное ' + token);
    expect(await dialogs.getByRole('list', { name: 'Беседы и каналы' }).getByRole('button').first().getAttribute('aria-label'))
      .toMatch(/^Группа:/);
    await expect(personalRow).toHaveAccessibleDescription(/^Непрочитанных:/);
    await tabs.getByRole('button', { name: 'Личные', exact: true }).click();
    await expect(groupRow).toHaveCount(0);
    await personalRow.click();
    await expect(active.locator(`[data-message-id="${personal}"]`)).toBeVisible();
    await expect.poll(async () => (await (await contexts[1].request.get(`/api/v1/messages/${personal}`)).json()).unread).toBe(false);
    expect((await (await contexts[1].request.get(`/api/v1/messages/${group}`)).json()).unread).toBe(true);
    const composer = page.getByRole('textbox', { name: 'Сообщение', exact: true });
    const composerFrame = page.locator('.chat-composer-main');
    const baseHeight = (await composerFrame.boundingBox())!.height;
    expect(baseHeight).toBe(44);
    await composer.fill('Черновик');
    await composer.press('Shift+Enter');
    await composer.pressSequentially('Вторая строка');
    await expect(composer).toHaveValue('Черновик\nВторая строка');
    expect((await composerFrame.boundingBox())!.height).toBeGreaterThan(baseHeight);
    await composer.fill('Длинный черновик\n'.repeat(35));
    expect((await composerFrame.boundingBox())!.height).toBeGreaterThan(baseHeight * 6);
    expect(await composer.evaluate(input => input.scrollHeight > input.clientHeight)).toBe(true);
    await tabs.getByRole('button', { name: 'Группы', exact: true }).click();
    await expect(personalRow).toHaveCount(0);
    await expect(groupRow).toBeVisible();
    await expect(composer).toHaveValue('Длинный черновик\n'.repeat(35));
    await groupRow.press('Shift+F10');
    await page.getByRole('menuitem', {name: 'Пометить прочитанным', exact: true}).click();
    await expect.poll(async () => (await (await contexts[1].request.get(`/api/v1/messages/${group}`)).json()).unread).toBe(false);
    await tabs.getByRole('button', { name: 'Все', exact: true }).click();
    const thread = page.getByRole('region', { name: 'Переписка', exact: true });
    await personalRow.click({button: 'right'});
    await page.getByRole('menuitem', {name: 'Закрепить', exact: true}).click();
    await expect(dialogs.getByRole('list', { name: 'Беседы и каналы' }).getByRole('button').first()).toHaveAttribute('aria-label', 'Личная беседа: Назначающий');
    await groupRow.click();
    await expect(composer).toHaveValue('');
    await personalRow.click();
    await expect(composer).toHaveValue('Длинный черновик\n'.repeat(35));
    await page.reload();
    await expect(active.locator(`[data-message-id="${personal}"]`)).toBeVisible();
    const actions = thread.getByRole('button', { name: 'Действия чата', exact: true });
    const menu = page.getByRole('menu', { name: 'Действия чата' });
    await actions.click();
    await expect(menu).toBeVisible();
    await actions.click();
    await expect(menu).toHaveCount(0);
    await expect(actions).toBeFocused();
    await actions.click();
    await page.getByRole('menuitem', {name: 'Открепить', exact: true}).click();
    await expect(thread.getByRole('button', { name: 'Отправить сообщение', exact: true })).toBeDisabled();
    await composer.fill('Enter ' + token);
    await composer.dispatchEvent('keydown', {key: 'Enter', isComposing: true});
    await expect(composer).toHaveValue('Enter ' + token);
    await expect(active.getByText('Enter ' + token, { exact: true })).toHaveCount(0);
    await composer.press('Enter');
    await expect(active.getByText('Enter ' + token, { exact: true })).toBeVisible();
    await expect(page.getByText('Сообщение отправлено.', {exact: true})).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(dialogs).toBeHidden();
    for (const name of ['Добавить файлы', 'Отправить сообщение']) {
      const target = thread.getByRole('button', { name, exact: true });
      expect(await target.boundingBox()).toMatchObject({ width: 44, height: 44 });
    }
    await composer.fill('Первая');
    await composer.press('Enter');
    await expect(composer).toHaveValue('Первая\n');
    await page.getByRole('button', { name: 'Назад к списку чатов', exact: true }).click();
    await expect(dialogs).toBeVisible();
    await expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
});

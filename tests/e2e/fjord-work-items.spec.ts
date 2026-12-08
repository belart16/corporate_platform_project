import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';

test('EN-008 «Фьорд»: рабочее письмо, мобильный возврат и участники поручения', async ({ browser, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Проверка работает с синтетическим локальным контуром.');
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const contexts = await Promise.all(['A', 'B'].map(() =>
    browser.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin }, viewport: { width: 1440, height: 900 } })));
  const [a, b] = contexts;
  try {
    for (const [index, letter] of ['A', 'B'].entries()) {
      expect((await contexts[index].request.post('/api/v1/auth/login', {
        data: { email: `person-${letter.toLowerCase()}@example.test`, password: env[`E00_PERSON_${letter}_PASSWORD`] }
      })).status()).toBe(201);
    }

    const articles = await a.request.get('/api/v1/mail/articles');
    expect(articles.ok()).toBe(true);
    const source = (await articles.json()).find((item: { subject: string }) => item.subject === 'E00 marketing — синтетическое письмо');
    expect(source).toMatchObject({ mailbox: 'marketing@example.test', sender: expect.any(String), created_at: expect.any(String) });
    const page = await a.newPage();
    const detailApi = '/api/v1/mail/articles/' + source.id;
    await page.route('**' + detailApi, async route => {
      const response = await route.fetch();
      const article = await response.json();
      await route.fulfill({ response, json: { ...article, body: article.body + '\n' + 'Синтетическая строка для проверки прокрутки.\n'.repeat(160) } });
    });
    await page.goto('/?article=' + source.id);
    const mailList = page.getByRole('region', { name: 'Список писем' });
    const selected = mailList.getByRole('button', { name: new RegExp(source.subject) });
    await expect(selected).toHaveAttribute('aria-current', 'true');
    const reader = page.getByRole('region', { name: 'Содержимое письма' });
    await expect(reader.getByRole('heading', { name: source.subject })).toBeVisible();
    await reader.focus();
    await page.keyboard.press('End');
    await expect.poll(() => reader.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.scrollingElement?.scrollTop)).toBe(0);
    await page.getByRole('button', { name: 'Ответить', exact: true }).click();
    await expect(reader.getByLabel('Подтверждаю отправку в тестовый ящик')).toBeVisible();
    await reader.getByRole('button', { name: 'Отмена' }).click();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(mailList).toBeHidden();
    await page.getByRole('button', { name: 'Назад', exact: true }).click();
    await expect(mailList).toBeVisible();
    expect(new URL(page.url()).searchParams.has('article')).toBe(false);
    await page.getByRole('button', { name: 'marketing@example.test', exact: true }).click();
    await expect(mailList.getByRole('button', { name: /E00 info/ })).toHaveCount(0);
    await selected.click();
    await page.getByRole('button', { name: 'Создать поручение' }).click();
    await reader.getByLabel('Исполнитель').selectOption({ label: 'Исполнитель' });
    const title = 'Проверка представления поручения ' + randomUUID();
    await reader.getByLabel('Инструкция').fill(title);
    const existing = await b.request.get('/api/v1/tasks');
    expect(existing.ok()).toBe(true);
    // The endpoint returns the nearest 50 deadlines, so anchor the synthetic task inside that window.
    const deadlines = (await existing.json()).map((item: { due_at: string }) => Date.parse(item.due_at));
    const first = Math.min(Date.now(), ...deadlines);
    await reader.getByLabel('Срок').fill(new Date(first - 86_400_000).toISOString().slice(0, 16));
    await reader.getByLabel('reference.txt').check();
    expect(await reader.getByLabel('unshared.txt').isChecked()).toBe(false);
    await reader.getByRole('button', { name: 'Назначить поручение' }).click();
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    const task = new URL(page.url()).searchParams.get('task');
    expect(task).toBeTruthy();

    const executor = await b.newPage();
    await executor.goto('/');
    await executor.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Поручения', exact: true }).click();
    await expect(executor.getByRole('button', { name: 'Назначено мне' })).toHaveAttribute('aria-pressed', 'true');
    await executor.getByRole('searchbox', { name: 'Поиск по поручениям' }).fill(title);
    const listedTask = executor.getByRole('button', { name: new RegExp(title) });
    await expect(listedTask).toBeVisible();
    await listedTask.click();
    await expect(executor.getByText('Назначающий', { exact: true })).toBeVisible();
    await expect(executor.getByRole('heading', { name: title })).toBeVisible();
    const details = await b.request.get('/api/v1/tasks/' + task);
    expect(await details.json()).toMatchObject({ creator_name: 'Назначающий', assignee_name: 'Исполнитель' });
    await executor.getByRole('button', { name: 'Открыть материалы письма' }).click();
    await expect(executor.getByRole('link', { name: 'reference.txt' })).toBeVisible();
    await expect(executor.getByRole('link', { name: 'unshared.txt' })).toHaveCount(0);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

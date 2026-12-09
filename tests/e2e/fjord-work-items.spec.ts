import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';

test('EN-008 «Фьорд»: рабочее письмо, мобильный возврат и участники поручения', async ({ browser, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Проверка работает с синтетическим локальным контуром.');
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const accounts = [['director', 'DIRECTOR'], ['person-b', 'B']];
  const contexts = await Promise.all(accounts.map(() =>
    browser.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin }, viewport: { width: 1440, height: 900 } })));
  const [a, b] = contexts;
  try {
    for (const [index, [email, key]] of accounts.entries()) {
      expect((await contexts[index].request.post('/api/v1/auth/login', {
        data: { email: `${email}@example.test`, password: env[`E00_PERSON_${key}_PASSWORD`] }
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
    await expect(page.getByRole('button', { name: 'Закрыть письмо', exact: true })).toBeVisible();
    const letterHeading = page.getByRole('article', { name: 'Письмо', exact: true }).getByRole('heading', { name: source.subject });
    const reader = page.getByRole('region', { name: 'Содержимое письма' });
    await expect(letterHeading).toBeVisible();
    const headingTop = (await letterHeading.boundingBox())!.y;
    await expect(reader.getByText('Дата', { exact: true })).toBeVisible();
    await reader.focus();
    await page.keyboard.press('End');
    await expect.poll(() => reader.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    expect((await letterHeading.boundingBox())!.y).toBe(headingTop);
    expect(await page.evaluate(() => document.scrollingElement?.scrollTop)).toBe(0);
    const reply = page.getByRole('button', { name: 'Ответить', exact: true });
    const replyForm = page.getByRole('form', { name: 'Ответ на тестовое письмо' });
    const taskForm = page.getByRole('form', { name: 'Новое поручение' });
    await expect(replyForm).toBeHidden();
    await expect(taskForm).toBeHidden();
    await reply.click();
    await expect(replyForm.getByLabel('Текст ответа')).toBeFocused();
    await expect(replyForm.getByLabel('Подтверждаю отправку в тестовый ящик')).toBeVisible();
    await expect(taskForm).toBeHidden();
    await replyForm.getByRole('button', { name: 'Отмена' }).click();
    await expect(reply).toBeFocused();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(mailList).toBeHidden();
    expect((await reader.boundingBox())!.width).toBeGreaterThan(300);
    await page.getByRole('button', { name: 'Закрыть письмо', exact: true }).click();
    await expect(mailList).toBeVisible();
    await expect(selected).toBeFocused();
    expect(new URL(page.url()).searchParams.has('article')).toBe(false);
    await mailList.getByRole('combobox', { name: 'Почтовый ящик' }).selectOption('marketing@example.test');
    await expect(mailList.getByRole('button', { name: /E00 info/ })).toHaveCount(0);
    await selected.click();
    await page.getByRole('button', { name: 'Создать поручение' }).click();
    await expect(replyForm).toBeHidden();
    await taskForm.getByLabel('Исполнитель').selectOption({ label: 'Исполнитель' });
    const title = 'Проверка представления поручения ' + randomUUID();
    await taskForm.getByLabel('Инструкция').fill(title);
    await taskForm.getByLabel('Срок').fill(new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 16));
    await expect(taskForm.getByLabel('reference.txt')).toBeChecked();
    await expect(taskForm.getByLabel('unshared.txt')).toBeChecked();
    await taskForm.getByLabel('unshared.txt').uncheck();
    await taskForm.getByLabel('Файлы поручения', { exact: true }).setInputFiles({
      name: 'Сверка.csv', mimeType: 'text/csv', buffer: Buffer.from('строка,дата')
    });
    const executor = await b.newPage();
    await executor.goto('/');
    const initialList = executor.waitForResponse(item => new URL(item.url()).pathname === '/api/v1/tasks');
    await executor.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Поручения', exact: true }).click();
    expect((await initialList).ok()).toBe(true);
    const taskList = executor.getByRole('region', { name: 'Список поручений' });
    const listedTask = taskList.getByRole('button', { name: new RegExp(title) });
    await expect(listedTask).toHaveCount(0);
    await taskForm.getByRole('button', { name: 'Назначить поручение' }).click();
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    const task = new URL(page.url()).searchParams.get('task');
    expect(task).toBeTruthy();

    await expect(executor.getByRole('button', { name: 'Назначено мне' })).toHaveAttribute('aria-pressed', 'true');
    await expect(listedTask).toBeVisible({ timeout: 15_000 });
    await expect(listedTask).toContainText('Ожидает результата');
    const taskSearch = executor.getByRole('searchbox', { name: 'Поиск по поручениям' });
    await taskSearch.fill(title);
    await expect(listedTask).toBeVisible();
    await listedTask.click();
    const taskHeading = executor.getByRole('heading', { name: title });
    await expect(taskHeading).toBeFocused();
    await expect(taskSearch).toHaveValue(title);
    await expect(listedTask).toHaveAttribute('aria-current', 'true');
    await expect(listedTask).toBeVisible();
    await expect(executor.getByRole('button', { name: 'Назад', exact: true })).toBeHidden();
    const detail = executor.getByRole('article', { name: 'Поручение', exact: true });
    await expect(detail.getByText('Директор', { exact: true })).toBeVisible();
    await expect(detail.getByText('Исполнитель', { exact: true })).toBeVisible();
    const instructionFile = detail.getByRole('link', { name: 'Сверка.csv', exact: true });
    await expect(instructionFile).toBeVisible();
    expect(await (await b.request.get((await instructionFile.getAttribute('href'))!)).text()).toBe('строка,дата');
    const details = await b.request.get('/api/v1/tasks/' + task);
    expect(await details.json()).toMatchObject({ creator_name: 'Директор', assignee_name: 'Исполнитель' });
    await executor.getByRole('button', { name: 'Открыть материалы письма' }).click();
    await expect(executor.getByRole('link', { name: 'reference.txt' })).toBeVisible();
    await expect(executor.getByRole('link', { name: 'unshared.txt' })).toHaveCount(0);
    await executor.getByRole('button', { name: 'Закрыть поручение' }).click();
    await expect(listedTask).toBeFocused();

    await executor.setViewportSize({ width: 390, height: 844 });
    await listedTask.click();
    await expect(taskList).toBeHidden();
    await expect(taskHeading).toBeFocused();
    await executor.getByRole('button', { name: 'Закрыть поручение', exact: true }).click();
    await expect(listedTask).toBeFocused();
    await expect(taskSearch).toHaveValue(title);
    expect(new URL(executor.url()).searchParams.has('task')).toBe(false);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

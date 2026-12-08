import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

test('US-018 самостоятельное поручение по праву директора, собственные файлы и отзыв доступа', async ({ browser, baseURL }) => {
  const origin = new URL(baseURL!);
  test.skip(origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname));
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const accounts = [['director', 'DIRECTOR'], ['person-b', 'B'], ['person-c', 'C']];
  const contexts = await Promise.all(accounts.map(() => browser.newContext({ baseURL: origin.origin, extraHTTPHeaders: { Origin: origin.origin } })));
  const [director, employee, observer] = contexts.map(context => context.request);
  let grant: string | undefined;
  try {
    const [directorId, employeeId] = await Promise.all(contexts.map(async (context, index) => {
      const [email, key] = accounts[index];
      const response = await context.request.post('/api/v1/auth/login', { data: {
        email: `${email}@example.test`, password: env[`E00_PERSON_${key}_PASSWORD`]
      } });
      expect(response.status()).toBe(201);
      return (await response.json()).id as string;
    }));
    const task = { assigneeId: employeeId, instruction: 'Проверить синтетическую смету', dueAt: new Date(Date.now() + 86_400_000).toISOString() };
    const key = () => ({ 'Idempotency-Key': randomUUID() });
    expect((await employee.get('/api/v1/tasks/assignees')).status()).toBe(403);
    expect((await employee.post('/api/v1/tasks', { data: task, headers: key() })).status()).toBe(403);
    expect((await observer.post('/api/v1/permissions/grants', { data: { userId: employeeId, operation: 'task_create' } })).status()).toBe(403);

    const page = await contexts[0].newPage();
    await page.goto('/');
    const nav = page.getByRole('navigation', { name: 'Разделы' });
    await nav.getByRole('button', { name: 'Поручения', exact: true }).click();
    await page.getByRole('button', { name: 'Создать поручение', exact: true }).click();
    const form = page.getByRole('form', { name: 'Новое поручение' });
    await form.getByLabel('Исполнитель').selectOption({ label: 'Исполнитель' });
    await form.getByLabel('Инструкция').fill(task.instruction);
    await form.getByLabel('Срок').fill(task.dueAt.slice(0, 16));
    await form.getByLabel('Файлы поручения', { exact: true }).setInputFiles({
      name: 'План.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
    });
    await form.getByRole('button', { name: 'Назначить поручение' }).click();
    const detail = page.getByRole('article', { name: 'Поручение' });
    await expect(detail.getByRole('heading', { name: task.instruction })).toBeVisible();
    const file = detail.getByRole('link', { name: 'План.svg' });
    const url = (await file.getAttribute('href'))!;
    expect((await employee.get(url)).headers()).toMatchObject({ 'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff' });
    expect((await observer.get(url)).status()).toBe(404);
    expect((await employee.get(`/api/v1/tasks/${new URL(page.url()).searchParams.get('task')}/materials`)).status()).toBe(404);
    await expect(detail.getByRole('button', { name: 'Открыть материалы письма' })).toHaveCount(0);

    await nav.getByRole('button', { name: 'Сотрудники', exact: true }).click();
    await page.getByRole('list', { name: 'Справочник сотрудников' }).getByRole('button', { name: /person-b@example\.test/ }).click();
    await page.getByRole('button', { name: 'Права доступа', exact: true }).click();
    await page.getByRole('button', { name: 'Выдать право', exact: true }).click();
    await page.getByLabel('Операция').selectOption('task_create');
    const response = page.waitForResponse(item => item.url().endsWith('/permissions/grants') && item.request().method() === 'POST');
    await page.getByRole('button', { name: 'Сохранить право' }).click();
    const granted = await response;
    expect(granted.status()).toBe(201);
    grant = (await granted.json()).id;
    expect(await (await employee.get('/api/v1/me')).json()).toMatchObject({ can_create_tasks: true });
    expect(await (await employee.get('/api/v1/tasks/assignees')).json()).toContainEqual({ id: employeeId, display_name: 'Исполнитель' });
    expect((await employee.post('/api/v1/tasks', { data: task, headers: key() })).status()).toBe(201);

    const headers = key();
    const data = { ...task, assigneeId: directorId };
    const multipart = (content: string) => {
      const value = new FormData();
      value.set('payload', JSON.stringify({ ...data, filenames: ['Смета.csv'] }));
      value.set('file', new Blob([content]), 'upload');
      return value;
    };
    const first = await employee.post('/api/v1/tasks', { multipart: multipart('1,2'), headers });
    expect(first.status()).toBe(201);
    expect(await (await employee.post('/api/v1/tasks', { multipart: multipart('1,2'), headers })).json()).toEqual(await first.json());
    expect((await employee.post('/api/v1/tasks', { multipart: multipart('1,3'), headers })).status()).toBe(409);
    expect((await director.post(`/api/v1/permissions/grants/${grant}/revoke`)).status()).toBe(201);
    grant = undefined;
    expect(await (await employee.get('/api/v1/me')).json()).toMatchObject({ can_create_tasks: false });
    expect((await employee.post('/api/v1/tasks', { data: task, headers: key() })).status()).toBe(403);
  } finally {
    if (grant) await director.post(`/api/v1/permissions/grants/${grant}/revoke`);
    await Promise.all(contexts.map(context => context.close()));
  }
});

import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

test('личный чат удаляется у одного участника и возвращается без старой истории', async ({ browser, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  test.skip(!['localhost', '127.0.0.1'].includes(new URL(origin).hostname), 'Требуется синтетический контур.');
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const contexts = await Promise.all(['tech', 'director', 'participant', 'observer'].map(() =>
    browser.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } })));
  const [tech, director, participant, outsider] = contexts.map(context => context.request);
  const path = '/api/v1';
  const employees = path + '/admin/employees';
  const suffix = randomUUID().slice(0, 8);
  const email = `test-chat-clear-${suffix}@example.test`;
  const password = 'Aa9' + randomUUID();
  let employee: string | undefined;
  try {
    await Promise.all([
      tech.post(path + '/auth/login', { data: { email: 'technician@example.test', password: env.E00_PERSON_TECH_PASSWORD } }),
      director.post(path + '/auth/login', { data: { email: 'director@example.test', password: env.E00_PERSON_DIRECTOR_PASSWORD } }),
      outsider.post(path + '/auth/login', { data: { email: 'person-c@example.test', password: env.E00_PERSON_C_PASSWORD } })
    ].map(async result => expect((await result).status()).toBe(201)));
    const department = await tech.post(path + '/admin/departments', { data: { name: `Тест удаления чата ${suffix}` } });
    expect(department.status()).toBe(201);
    const created = await tech.post(employees, { data: { email, password, display_name: `Тестовый участник ${suffix}`,
      department_id: (await department.json()).id, role: 'employee' } });
    expect(created.status()).toBe(201);
    const { id: member } = await created.json() as { id: string };
    employee = member;
    await expect.poll(async () => {
      const users = await (await tech.get(employees)).json() as { id: string; chat_status: string }[];
      return users.find(user => user.id === member)?.chat_status;
    }, { timeout: 45_000 }).toBe('ready');
    expect((await participant.post(path + '/auth/login', { data: { email, password } })).status()).toBe(201);
    const text = `Личный черновик ${suffix}`;
    const multipart = new FormData();
    multipart.set('payload', JSON.stringify({ recipientId: member, content: text, filenames: ['draft.txt'] }));
    multipart.append('file', new Blob(['Synthetic personal file']), 'upload');
    const sent = await director.post(path + '/messages/with-file', { headers: { 'Idempotency-Key': randomUUID() }, multipart });
    expect(sent.status()).toBe(201);
    const { id } = await sent.json() as { id: number };
    const message = `${path}/messages/${id}`;
    const clear = `${path}/chat/direct/${id}/clear`;
    expect((await outsider.post(clear)).status()).toBe(404);
    expect((await participant.post(message + '/activity', { data: { selection: 'starred', selected: true } })).status()).toBe(201);

    const page = await contexts[2].newPage();
    await page.goto('/');
    const directory = page.getByRole('searchbox', { name: 'Поиск чатов', exact: true });
    const filters = page.getByRole('group', { name: 'Тип чата' });
    const row = page.getByRole('button', { name: 'Личная беседа: Директор', exact: true });
    await expect(row).toBeVisible();
    await directory.fill(text);
    await expect(row).toHaveCount(0);
    await directory.fill('директор');
    await expect(row).toBeVisible();
    await filters.getByRole('button', { name: 'Группы', exact: true }).click();
    await expect(row).toHaveCount(0);
    await filters.getByRole('button', { name: 'Личные', exact: true }).click();
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.getByText(text, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Поиск по сообщениям', exact: true }).click();
    const search = page.getByRole('searchbox', { name: 'Поиск по сообщениям', exact: true });
    await search.fill(text);
    await search.press('Enter');
    await expect(page.getByRole('region', { name: 'Результаты поиска', exact: true }).getByText(text, { exact: true })).toBeVisible();
    await search.press('Escape');
    await expect(search).toHaveCount(0);
    await page.getByRole('button', { name: 'Действия чата', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Удалить чат', exact: true }).click();
    await page.getByRole('dialog', { name: 'Удалить чат?' }).getByRole('button', { name: 'Удалить чат', exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(page.getByText(text, { exact: true })).toHaveCount(0);
    const afterClear = await participant.post(clear);
    expect(afterClear.status()).toBe(201);
    expect(await afterClear.json()).toMatchObject({ through: id });
    for (const url of [message, message + '/files/1', `${path}/messages?conversation=${id}`]) {
      expect((await participant.get(url)).status()).toBe(404);
    }
    expect((await participant.post(message + '/read')).status()).toBe(404);
    expect((await participant.post(message + '/activity', { data: { selection: '1f44d', selected: true } })).status()).toBe(404);
    expect(await (await participant.get(`${path}/messages?${new URLSearchParams({ q: text, starred: 'true' })}`)).json()).toEqual([]);
    expect((await director.get(message)).status()).toBe(200);
    expect(await (await director.get(message + '/files/1')).text()).toBe('Synthetic personal file');

    const fresh = 'Новая переписка ' + suffix;
    const response = await director.post(path + '/messages', { data: { recipientId: member, content: fresh } });
    expect(response.status()).toBe(201);
    const { id: latest } = await response.json() as { id: number };
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.getByText(fresh, { exact: true })).toBeVisible();
    await expect(page.getByText(text, { exact: true })).toHaveCount(0);
    const historyUrl = `${path}/messages?conversation=${latest}`;
    expect(await (await participant.get(historyUrl)).json()).toEqual([expect.objectContaining({ id: latest })]);
    expect(await (await director.get(historyUrl)).json()).toEqual([expect.objectContaining({ id }), expect.objectContaining({ id: latest })]);
    await page.reload();
    await expect(page.getByText(fresh, { exact: true })).toBeVisible();
    await expect(page.getByText(text, { exact: true })).toHaveCount(0);
  } finally {
    if (employee) await tech.post(`${path}/users/${employee}/deactivate`);
    await Promise.all(contexts.map(context => context.close()));
  }
});

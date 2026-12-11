import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { syntheticLogin } from './synthetic-login';

test('US-019: результат с файлом сохраняется целиком и скачивается только по правам задачи', async ({ browser, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Проверка работает с синтетическим локальным контуром.');
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const accounts = [['director', 'DIRECTOR'], ['person-b', 'B'], ['person-c', 'C']];
  const contexts = await Promise.all(accounts.map(() => browser.newContext({ baseURL: site.origin,
    extraHTTPHeaders: { Origin: site.origin }, viewport: { width: 1440, height: 900 } })));
  const [creator, executor, outsider] = contexts;
  try {
    for (const [index, [email, key]] of accounts.entries()) {
      await syntheticLogin(contexts[index].request, {
        email: `${email}@example.test`, password: env[`E00_PERSON_${key}_PASSWORD`]
      });
    }
    const user = await (await executor.request.get('/api/v1/me')).json();
    const articles = await (await creator.request.get('/api/v1/mail/articles')).json();
    const source = articles.find((item: { subject: string }) => item.subject === 'E00 marketing — синтетическое письмо');
    expect(source).toBeTruthy();

    async function task(instruction: string) {
      const response = await creator.request.post('/api/v1/tasks', { headers: { 'Idempotency-Key': randomUUID() }, data: {
        sourceId: source.id, assigneeId: user.id, instruction, dueAt: new Date(Date.now() + 86_400_000).toISOString(), attachmentIds: []
      } });
      expect(response.status()).toBe(201);
      return '/api/v1/tasks/' + (await response.json()).id;
    }

    const path = await task('Проверить вложение результата');
    const endpoint = path + '/result';
    const filename = 'Отчёт.html';
    const bytes = Buffer.from('<h1>Синтетический отчёт</h1>');
    function upload(count = 1, content = bytes) {
      const data = new FormData();
      for (let index = 0; index < count; index++) data.append('file', new Blob([new Uint8Array(content)], { type: 'text/html' }), 'upload');
      data.set('payload', JSON.stringify({ filenames: Array.from({ length: count }, () => filename) }));
      return data;
    }

    expect((await creator.request.post(endpoint, { multipart: upload() })).status()).toBe(404);
    expect((await executor.request.post(endpoint, { multipart: upload(6) })).status()).toBe(400);
    expect(await (await executor.request.get(path)).json()).toMatchObject({ result_at: null, result_files: [] });

    const page = await executor.newPage();
    await page.goto('/?task=' + path.split('/').at(-1));
    await page.getByLabel('Файлы результата', { exact: true }).setInputFiles({ name: filename, mimeType: 'text/html', buffer: bytes });
    await page.getByRole('button', { name: 'Представить результат' }).click();
    const actions = page.getByRole('group', { name: 'Управление поручением' });
    await expect(actions.getByText('Результат представлен', { exact: true })).toBeVisible();
    await expect(actions.getByRole('button', { name: 'Закрыть поручение' })).toBeVisible();
    const link = page.getByRole('link', { name: filename, exact: true });
    await expect(link).toBeVisible();
    const saved = await (await executor.request.get(path)).json();
    expect(saved).toMatchObject({ result: null, result_at: expect.any(String), result_files: [{ id: expect.any(String), filename, size: bytes.length }] });
    expect((await executor.request.post(endpoint, { multipart: upload() })).status()).toBe(201);
    expect((await executor.request.post(endpoint, { multipart: upload(1, Buffer.from('Другие данные')) })).status()).toBe(404);
    expect(await (await executor.request.get(path)).json()).toEqual(saved);

    const url = `${endpoint}/files/${saved.result_files[0].id}`;
    expect(await link.getAttribute('href')).toBe(url);
    for (const context of [creator, executor]) {
      const downloaded = await context.request.get(url);
      expect(downloaded.status()).toBe(200);
      expect(downloaded.headers()).toMatchObject({ 'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`, 'x-content-type-options': 'nosniff' });
      expect(await downloaded.body()).toEqual(bytes);
    }
    expect((await outsider.request.get(path)).status()).toBe(404);
    expect((await outsider.request.get(url)).status()).toBe(404);

    const old = await task('Проверить текстовый результат');
    const result = 'Результат без файлов';
    expect((await executor.request.post(old + '/result', { data: { result } })).status()).toBe(201);
    expect(await (await creator.request.get(old)).json()).toMatchObject({ result, result_files: [] });
    expect((await creator.request.get(`${old}/result/files/${saved.result_files[0].id}`)).status()).toBe(404);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

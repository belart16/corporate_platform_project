import { expect, test, type Browser } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { parseEnv } from 'node:util';

async function login(browser: Browser, origin: string, letter: 'A' | 'B' | 'C') {
  const context = await browser.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  const data = { email: `person-${letter.toLowerCase()}@example.test`,
    password: parseEnv(readFileSync('.env.integration', 'utf8'))[`E00_PERSON_${letter}_PASSWORD`] };
  let response = await context.request.post('/api/v1/auth/login', { data });
  if (response.status() === 429) {
    await response.dispose();
    await setTimeout(60_000);
    response = await context.request.post('/api/v1/auth/login', { data });
  }
  expect(response.status()).toBe(201);
  return { context, api: context.request, id: (await response.json()).id as string };
}

const endpoint = '/api/v1/messages/with-file';

test('US-007 файл в личном чате и группе, проверка байтов и прямой ссылки', async ({ browser, baseURL }) => {
  const origin = new URL(baseURL!);
  test.skip(origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname),
    'Для проверки нужен локальный синтетический контур.');
  test.setTimeout(150_000);
  const a = await login(browser, origin.origin, 'A');
  const b = await login(browser, origin.origin, 'B');
  const c = await login(browser, origin.origin, 'C');
  try {
    const key = randomUUID();
    const filename = 'Синтетический документ.txt';
    const bytes = Buffer.from(`Вложение US-007 ${key}`, 'utf8');
    const headers = { 'Idempotency-Key': key };
    const payload = JSON.stringify({ recipientId: b.id, content: '', filename });
    const file = { name: 'upload', mimeType: 'application/octet-stream', buffer: bytes };
    const options = { headers, multipart: { payload, file } };
    expect((await a.api.post(endpoint, { ...options, headers: { ...headers, Origin: 'https://other.example.test' } })).status()).toBe(403);
    const sent = await a.api.post(endpoint, options);
    expect(sent.status()).toBe(201);
    const { id } = await sent.json();
    expect(await (await a.api.post(endpoint, options)).json()).toEqual({ id });
    expect((await a.api.post(endpoint, { headers, multipart: { payload, file: { ...file, buffer: Buffer.from('Другие байты') } } })).status()).toBe(409);

    const path = `/api/v1/messages/${id}/files/1`;
    const incoming = await b.api.get(path);
    expect(incoming.status()).toBe(200);
    expect(await incoming.body()).toEqual(bytes);
    expect(incoming.headers()['content-disposition']).toContain(encodeURIComponent(filename));
    expect(incoming.headers()['x-content-type-options']).toBe('nosniff');
    expect((await c.api.get(path)).status()).toBe(404);
    expect((await b.api.get(`/api/v1/messages/${id}/files/2`)).status()).toBe(404);
    const visitor = await browser.newContext({ baseURL: origin.origin });
    try { expect((await visitor.request.get(path)).status()).toBe(401); }
    finally { await visitor.close(); }

    const files = [
      { name: 'Таблица.xlsx', buffer: readFileSync('tests/e2e/fixtures/us007.xlsx') },
      { name: 'Презентация.pptx', buffer: readFileSync('tests/e2e/fixtures/us007.pptx') },
      { name: 'Заметка.md', buffer: Buffer.from('# Заметка US-007\n\n' + key) }
    ].map(file => ({ ...file, mimeType: 'application/octet-stream' }));
    const batchKey = randomUUID();
    const sendBatch = (items: typeof files, requestKey = batchKey) => {
      const multipart = new FormData();
      multipart.set('payload', JSON.stringify({ recipientId: b.id, content: '', filenames: items.map(item => item.name) }));
      for (const item of items) multipart.append('file', new Blob([new Uint8Array(item.buffer)]), 'upload');
      return a.api.post(endpoint, { headers: { 'Idempotency-Key': requestKey }, multipart });
    };
    const batch = await sendBatch(files);
    expect(batch.status()).toBe(201);
    const { id: batchId } = await batch.json();
    expect(await (await sendBatch(files)).json()).toEqual({ id: batchId });
    expect((await sendBatch([...files].reverse())).status()).toBe(409);
    expect((await sendBatch([...files, ...files], randomUUID())).status()).toBe(400);
    const stored = await (await b.api.get(`/api/v1/messages/${batchId}`)).json();
    expect(stored).toMatchObject({ files: [1, 2, 3], file_names: files.map(item => item.name) });
    for (const [index, item] of files.entries()) {
      const link = `/api/v1/messages/${batchId}/files/${index + 1}`;
      const download = await b.api.get(link);
      expect(download.status()).toBe(200);
      expect(download.headers()['content-disposition']).toContain(encodeURIComponent(item.name));
      expect(await download.body()).toEqual(item.buffer);
      expect((await c.api.get(link)).status()).toBe(404);
    }

    const page = await a.context.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('button', { name: 'Создать группу', exact: true }).click();
    await page.getByLabel('Название группы').fill('Материалы US-007 ' + key.slice(0, 8));
    await page.getByRole('button', { name: 'Далее', exact: true }).click();
    await page.getByRole('checkbox', {name:'Исполнитель', exact:true}).check({timeout:10_000});
    await page.getByRole('checkbox', {name:'Наблюдатель', exact:true}).check({timeout:10_000});
    await page.getByRole('dialog').getByRole('button', { name: 'Создать', exact: true }).click();
    const attachmentButton = page.getByRole('button', { name: 'Добавить файлы', exact: true });
    await expect(attachmentButton).toHaveAccessibleDescription(/До 5 файлов, всего до 100 МиБ/);
    const picker = page.getByLabel('Файлы', { exact: true });
    await picker.setInputFiles(files);
    const attachmentDialog = page.getByRole('region', { name: /Выбрано файлов/ });
    await expect(attachmentDialog).toBeVisible();
    await attachmentDialog.getByLabel('Дополнительные файлы').evaluate((input, limit) => {
      const selection = new DataTransfer();
      selection.items.add(new File([new Uint8Array(limit + 1)], 'Лишний файл.txt', { type: 'text/plain' }));
      input.files = selection.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, 100 * 1024 * 1024);
    const selected = page.getByRole('list', { name: 'Выбранные файлы' });
    await expect(page.getByText(/До 5 файлов, всего до 100 МиБ/)).toHaveCount(0);
    await expect(selected.getByRole('listitem')).toHaveCount(4);
    const oversize = page.getByText('Вложения вместе превышают 100 МиБ.', { exact: true });
    await expect(oversize).toBeVisible();
    const remove = selected.getByRole('button', { name: 'Удалить Лишний файл.txt', exact: true });
    await remove.click();
    await expect(selected.getByRole('listitem')).toHaveCount(3);
    await expect(oversize).toHaveCount(0);
    await attachmentDialog.getByLabel('Подпись', { exact: true }).fill('Синтетическая подпись US-007 ' + key);
    await attachmentDialog.getByLabel('Подпись', { exact: true }).press('Escape');
    await expect(attachmentButton).toBeFocused();
    await attachmentButton.click();
    await expect(attachmentDialog.getByLabel('Подпись', { exact: true })).toHaveValue('Синтетическая подпись US-007 ' + key);
    await expect(selected.getByRole('listitem')).toHaveCount(3);
    const groupPost = page.waitForResponse(item => item.url().endsWith(endpoint) && item.request().method() === 'POST');
    await attachmentDialog.getByRole('button', { name: 'Отправить файлы' }).click();
    const grouped = await groupPost;
    expect(grouped.status()).toBe(201);
    const groupMessage = (await grouped.json()).id;
    const groupDetails = await (await c.api.get(`/api/v1/messages/${groupMessage}`)).json();
    expect(groupDetails.file_names).toEqual(files.map(item => item.name));
    for (const [index, item] of files.entries()) {
      const groupFile = `/api/v1/messages/${groupMessage}/files/${index + 1}`;
      expect(await (await c.api.get(groupFile)).body()).toEqual(item.buffer);
      await expect(page.locator(`a[href="${groupFile}"]`)).toContainText(item.name);
    }

    const invalid = (name: string, buffer: Buffer) => a.api.post(endpoint, {
      headers: { 'Idempotency-Key': randomUUID() }, multipart: { payload: JSON.stringify({ recipientId: b.id, content: '', filename: name }),
        file: { ...file, buffer } }
    });
    expect((await invalid('not-a-pdf.pdf', bytes)).status()).toBe(415);
    expect((await invalid('empty.txt', Buffer.alloc(0))).status()).toBe(400);
    expect((await invalid('large.txt', Buffer.alloc(5 * 1024 * 1024 + 1, 0x41))).status()).toBe(201);
  } finally {
    await Promise.all([a, b, c].map(user => user.context.close()));
  }
});

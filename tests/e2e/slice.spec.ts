import { expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

const local = () => parseEnv(readFileSync('.env.integration', 'utf8'));

async function login(browser: Browser, letter: 'A' | 'B' | 'C' | 'DIRECTOR', origin: string) {
  const context = await browser.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  const credentials = {
    data: { email: letter === 'DIRECTOR' ? 'director@example.test' : `person-${letter.toLowerCase()}@example.test`,
      password: local()[`E00_PERSON_${letter}_PASSWORD`] }
  };
  let response = await context.request.post('/api/v1/auth/login', credentials);
  if (response.status() === 429) {
    await response.dispose();
    await delay(60_000);
    response = await context.request.post('/api/v1/auth/login', credentials);
  }
  expect(response.status()).toBe(201);
  return { context, id: (await response.json()).id, api: context.request };
}

test('EN-002 вход через форму по обоим локальным адресам', async ({ browser, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Проверка двух адресов применяется к локальному HTTP-стенду.');

  for (const host of ['localhost', '127.0.0.1']) {
    site.hostname = host;
    const page = await browser.newPage();
    try {
      await page.goto(site.origin);
      await page.getByLabel('Тестовая почта').fill('person-a@example.test');
      await page.getByLabel('Пароль').fill(local().E00_PERSON_A_PASSWORD);
      const loginResponse = page.waitForResponse(site.origin + '/api/v1/auth/login');
      await page.getByRole('button', { name: 'Войти', exact: true }).click();
      expect((await loginResponse).status()).toBe(201);
      const profile = await page.request.get(site.origin + '/api/v1/me');
      expect(await profile.json()).toMatchObject({ email: 'person-a@example.test', display_name: 'Назначающий' });
      await page.getByRole('button', { name: 'Меню профиля' }).click();
      await page.getByRole('button', { name: 'Выйти', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
    } finally {
      await page.context().close();
    }
  }
});

test('EN-004 письмо → поручение → уведомление → результат, третьему доступ запрещён', async ({ browser, baseURL }) => {
  const a = await login(browser, 'DIRECTOR', baseURL!);
  const b = await login(browser, 'B', baseURL!);
  const c = await login(browser, 'C', baseURL!);
  const list = async (): Promise<{ id: string; mailbox: string; subject: string }[]> =>
    (await a.api.get('/api/v1/mail/articles')).json();
  await expect.poll(async () => (await list()).map(item => item.mailbox),
    { timeout: 80_000 }).toEqual(expect.arrayContaining(['info@example.test', 'marketing@example.test']));
  const observerTasks = await c.api.get('/api/v1/tasks');
  expect(observerTasks.status()).toBe(200);
  const observerSources = new Set((await observerTasks.json())
    .map((task: { source_id: string }) => task.source_id));
  const source = (await list()).find(item => /^E00 (info|marketing) — синтетическое письмо$/.test(item.subject) &&
    !observerSources.has(item.id));
  if (!source) throw new Error('Для проверки нужен исходный материал, который ранее не выдавался наблюдателю.');
  const sourceUrl = '/api/v1/mail/articles/' + source.id;
  expect((await c.api.get(sourceUrl)).status()).toBe(404);
  const article = await (await a.api.get(sourceUrl)).json();
  expect(article.body).toContain('Синтетическое письмо');
  expect(article.files).toHaveLength(2);
  const file = article.files.find((entry: { filename: string }) => entry.filename === 'reference.txt');
  const unshared = article.files.find((entry: { filename: string }) => entry.filename === 'unshared.txt');
  expect(file).toBeDefined();
  expect(unshared).toBeDefined();
  const fileUrl = sourceUrl + '/files/' + file.id;
  const fileResponse = await a.api.get(fileUrl);
  expect(fileResponse.status()).toBe(200);
  const checksum = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
  expect(checksum(await fileResponse.body())).toBe(checksum('Синтетическое вложение для исполнителя.'));
  const unsharedFileUrl = sourceUrl + '/files/' + unshared.id;
  const data = {
    sourceId: source.id, assigneeId: b.id, instruction: 'Проверить синтетический расчёт',
    dueAt: new Date(Date.now() + 86_400_000).toISOString(), attachmentIds: [file.id]
  };
  const headers = { 'Idempotency-Key': randomUUID() };
  const responses = await Promise.all([a.api.post('/api/v1/tasks', { data, headers }), a.api.post('/api/v1/tasks', { data, headers })]);
  for (const response of responses) expect(response.status()).toBe(201);
  const [{ id: task }, duplicate] = await Promise.all(responses.map(response => response.json()));
  expect(duplicate.id).toBe(task);
  const taskUrl = '/api/v1/tasks/' + task;
  await expect.poll(async () => (await (await b.api.get('/api/v1/notifications')).json())
    .filter((entry: { task_id: string }) => entry.task_id === task).length).toBe(1);
  expect((await b.api.get(taskUrl)).status()).toBe(200);
  expect((await b.api.get(fileUrl)).status()).toBe(200);
  for (const path of [taskUrl, sourceUrl, fileUrl]) {
    expect((await c.api.get(path)).status(), path).toBe(404);
  }
  const observerNotices = await c.api.get('/api/v1/notifications');
  expect(observerNotices.status()).toBe(200);
  expect(await observerNotices.json()).not.toContainEqual(expect.objectContaining({ task_id: task }));
  expect((await c.api.post(taskUrl + '/result', { data: { result: 'чужой результат' } })).status()).toBe(404);
  const cPage = await c.context.newPage();
  await cPage.setViewportSize({ width: 390, height: 844 });
  await cPage.goto('/?task=' + task);
  await expect(cPage.getByRole('alert')).toHaveText('Объект недоступен');
  await expect(cPage.getByText('Проверить синтетический расчёт', { exact: true })).toHaveCount(0);
  const bPage = await b.context.newPage();
  await bPage.goto('/');
  const bell = bPage.getByRole('button', { name: 'Уведомления', exact: true });
  const notifications = bPage.getByRole('region', { name: 'Уведомления', exact: true });
  await bell.click();
  await expect(notifications).toBeVisible();
  await expect(bPage.getByRole('heading', { name: 'Чаты', exact: true })).toBeVisible();
  expect(new URL(bPage.url()).searchParams.has('task')).toBe(false);
  await bPage.keyboard.press('Escape');
  await expect(notifications).toBeHidden();
  await expect(bell).toBeFocused();
  await bell.click();
  await notifications.locator(`[data-task-id="${task}"]`).click();
  await test.step('Два поручения из одного письма показывают разные выбранные файлы', async () => {
    const second = await a.api.post('/api/v1/tasks', {
      headers: { 'Idempotency-Key': randomUUID() },
      data: { ...data, instruction: 'Проверить второе вложение', attachmentIds: [unshared.id] }
    });
    expect(second.status()).toBe(201);
    const otherTaskUrl = '/api/v1/tasks/' + (await second.json()).id;
    expect((await b.api.get(unsharedFileUrl)).status()).toBe(200);

    await bPage.getByRole('button', { name: 'Открыть материалы письма' }).click();
    await expect(bPage.getByRole('link', { name: 'reference.txt' })).toBeVisible();
    await expect(bPage.getByRole('link', { name: 'unshared.txt' })).toHaveCount(0);
    await expect(bPage.getByRole('heading', { name: 'Поручения' })).toBeAttached();
    const selectedUrl = `${taskUrl}/materials/files/${file.id}`;
    await expect(bPage.getByRole('link', { name: 'reference.txt' })).toHaveAttribute('href', selectedUrl);
    const selected = await b.api.get(selectedUrl);
    expect(selected.status()).toBe(200);
    expect(checksum(await selected.body())).toBe(checksum(await fileResponse.body()));
    expect((await b.api.get(`${taskUrl}/materials/files/${unshared.id}`)).status()).toBe(404);
    expect((await a.api.get(`${taskUrl}/materials/files/${unshared.id}`)).status()).toBe(404);
    const other = await b.api.get(`${otherTaskUrl}/materials`);
    expect(other.status()).toBe(200);
    expect((await other.json()).files).toEqual([unshared]);
    expect((await b.api.get(`${otherTaskUrl}/materials/files/${unshared.id}`)).status()).toBe(200);
    expect((await b.api.get(`${otherTaskUrl}/materials/files/${file.id}`)).status()).toBe(404);
    expect((await c.api.get(`${taskUrl}/materials`)).status()).toBe(404);
    expect((await c.api.get(selectedUrl)).status()).toBe(404);
  });
  await bPage.getByLabel('Результат', { exact: true }).fill('Расчёт проверен');
  await bPage.getByRole('button', { name: 'Представить результат' }).click();
  await expect(bPage.getByText('Расчёт проверен', { exact: true })).toBeVisible();
  expect((await (await a.api.get(taskUrl)).json()).result).toBe('Расчёт проверен');
  console.log(`EN-004 source=${source.id} file=${file.id} task=${task} notification=${task} C=404`);
});

test('T-012 отзыв чтения ящика сохраняет только материалы выданного поручения', async ({ browser, playwright, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || site.port !== (process.env.PLATFORM_PORT ?? '15173') || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Фикстура предназначена для локального corp-e00.');

  const a = await login(browser, 'A', site.origin);
  const employee = await playwright.request.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } });
  const userId = randomUUID();
  const taskId = randomUUID();
  const email = `t012-${userId}@example.test`;
  const password = randomUUID();
  const mailboxUrl = '/api/v1/mail/articles';
  const compose = ['--context', 'desktop-linux', 'compose', '-p', 'corp-e00', '--env-file', '.env',
    '--env-file', '.env.integration', '--env-file', '.env.runtime', '-f', 'compose.yaml', '-f', 'compose.real.yaml'];
  // PostgreSQL задаёт два основания, проверки выполняет приложение через реальные маршруты.
  function fixture(sql: string, inputs: Record<string, string | number> = {}) {
    execFileSync('docker', [...compose, 'exec', '-T', 'worker', 'node', '--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { db, transaction } from './backend/dist/db.js';
      import { hashPassword } from './backend/dist/auth/crypto.js';
      const { userId, taskId, email, password, sourceId, fileId } = JSON.parse(readFileSync(0, 'utf8'));
      try { await transaction(async client => { ${sql} }); } finally { await db.end(); }
    `], { input: JSON.stringify({ userId, taskId, email, ...inputs }), timeout: 25_000 });
  }

  try {
    const list = await a.api.get(mailboxUrl);
    expect(list.status()).toBe(200);
    const entries: { id: string; mailbox: string; subject: string }[] = await list.json();
    const seed = /^E00 (info|marketing) — синтетическое письмо$/;
    const source = entries.find(item => seed.test(item.subject));
    const otherSource = entries.find(item => seed.test(item.subject) && item.mailbox !== source?.mailbox);
    if (!source || !otherSource) throw new Error('В обоих ящиках должны быть исходные письма E00.');
    const articleUrl = `${mailboxUrl}/${source.id}`;
    const original = await a.api.get(articleUrl);
    expect(original.status()).toBe(200);
    const { files }: { files: { id: number; filename: string }[] } = await original.json();
    expect(files).toHaveLength(2);
    const [shared, unshared] = files;

    fixture(`
      await client.query('INSERT INTO app_user (id, email, password_hash, display_name) VALUES ($1, $2, $3, $4)',
        [userId, email, await hashPassword(password), 'T-012']);
      await client.query("INSERT INTO business_grant (user_id, group_id, operation) SELECT $1, group_id, 'mail_read' FROM mail_article WHERE id = $2",
        [userId, sourceId]);
      await client.query(
        'INSERT INTO task (id, creator_id, assignee_id, source_id, instruction, due_at, attachment_ids, request_key, request_hash) ' +
        'VALUES ($1, $2, $2, $3, $4, now(), ARRAY[$5::bigint], $1, $4)', [taskId, userId, sourceId, 'T-012', fileId]);
    `, { sourceId: source.id, fileId: shared.id, password });

    expect((await employee.post('/api/v1/auth/login', { data: { email, password } })).status()).toBe(201);
    const visible = await employee.get(mailboxUrl);
    expect(visible.status()).toBe(200);
    expect(await visible.json()).toContainEqual(source);
    expect((await employee.get(`${mailboxUrl}/${otherSource.id}`)).status()).toBe(404);
    expect((await employee.get(`${articleUrl}/files/${unshared.id}`)).status()).toBe(200);
    expect((await employee.post('/api/v1/mail/replies', {
      headers: { 'Idempotency-Key': randomUUID() }, data: { sourceId: source.id, body: 'Синтетический ответ', confirmed: true }
    })).status()).toBe(404);

    fixture("await client.query('DELETE FROM business_grant WHERE user_id = $1', [userId]);");

    const revoked = await employee.get(mailboxUrl);
    expect(revoked.status()).toBe(200);
    expect(await revoked.json()).toEqual([]);
    expect((await employee.get(`/api/v1/tasks/${taskId}`)).status()).toBe(200);
    const remaining = await employee.get(articleUrl);
    expect(remaining.status()).toBe(200);
    expect(await remaining.json()).toMatchObject({ canAssign: false, canReply: false, files: [shared] });
    expect((await employee.get(`${articleUrl}/files/${shared.id}`)).status()).toBe(200);
    expect((await employee.get(`${articleUrl}/files/${unshared.id}`)).status()).toBe(404);
  } finally {
    try {
      fixture(`
        await client.query('DELETE FROM app_session WHERE user_id = $1', [userId]);
        await client.query('DELETE FROM business_grant WHERE user_id = $1', [userId]);
        await client.query('DELETE FROM task WHERE id = $1 AND assignee_id = $2', [taskId, userId]);
        await client.query('DELETE FROM app_user WHERE id = $1 AND email = $2', [userId, email]);
      `);
    } finally {
      await employee.dispose();
      await a.context.close();
    }
  }
});

async function replayMessageIds(page: Page, cursor: number, lastMessage: number) {
  return page.evaluate(async ({ cursor, lastMessage }) => {
    const stream = await fetch('/api/v1/events', {
      headers: { 'Last-Event-ID': String(cursor) }, signal: AbortSignal.timeout(15_000)
    });
    if (!stream.ok || !stream.body) throw new Error('Поток Zulip недоступен');
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    const ids: number[] = [];
    let pending = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Поток завершился до сообщения');
        pending += decoder.decode(value, { stream: true });
        const frames = pending.split('\n\n');
        pending = frames.pop() ?? '';
        for (const frame of frames) {
          const id = /^id: (\d+)$/m.exec(frame)?.[1];
          if (!id || !frame.includes('\nevent: message\n')) continue;
          ids.push(Number(id));
          if (Number(id) === lastMessage) return ids;
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }, { cursor, lastMessage });
}

test('EN-002 / US-004 / US-005 чат использует отдельные личности Zulip', async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const a = await login(browser, 'A', baseURL!);
  const b = await login(browser, 'B', baseURL!);
  const c = await login(browser, 'C', baseURL!);
  const bPage = await b.context.newPage();
  await bPage.goto('/');
  await expect(bPage.getByRole('heading', { name: 'Чаты' })).toBeAttached();
  await expect(bPage.getByText(/Подключаемся к чату|Восстанавливаем соединение/)).toHaveCount(0);
  const body = 'Синтетический уникальный чат ' + randomUUID().replaceAll('-', '');
  const response = await a.api.post('/api/v1/messages', { data: { recipientId: b.id, content: body } });
  expect(response.status()).toBe(201);
  const { id } = await response.json();
  const path = '/api/v1/messages/' + id;
  const received = await b.api.get(path);
  expect(received.status()).toBe(200);
  const message = await received.json();
  expect(message.content).toBe(body);
  expect(message.sender).toBe('Назначающий');
  const personal = bPage.getByRole('button', { name: 'Личная беседа: Назначающий', exact: true });
  await expect(personal).toContainText(body);
  await personal.click();
  await expect(bPage.getByText(body, { exact: true })).toBeVisible();
  expect((await c.api.get(path)).status()).toBe(404);
  expect(await (await c.api.get('/api/v1/messages?q=' + encodeURIComponent(body))).json()).toEqual([]);
  expect((await a.api.post('/api/v1/messages', { data: { recipientId: b.id, content: body, senderId: c.id } })).status()).toBe(400);
  expect((await a.api.post('/api/v1/messages', {
    headers: { Origin: 'https://other.example.test' }, data: { recipientId: b.id, content: body }
  })).status()).toBe(403);
  const marker = 'Материалы закрытого чата E00';
  const search = '/api/v1/messages?q=' + encodeURIComponent(marker);
  const closed = (await (await b.api.get(search)).json()).find((item: { content: string }) => item.content.includes(marker));
  expect(closed.files).toEqual([1]);
  const file = '/api/v1/messages/' + closed.id + '/files/1';
  const allowed = await b.api.get(file);
  expect(allowed.status()).toBe(200);
  expect(await allowed.text()).toContain('Синтетическое вложение Zulip');
  expect((await c.api.get(file)).status()).toBe(404);
  expect(await (await c.api.get(search)).json()).toEqual([]);
  await test.step('US-004 восстановление событий выдаёт только сообщения пользователя', async () => {
    const sentinel = await a.api.post('/api/v1/messages', { data: { recipientId: c.id, content: 'Проверка событий ' + randomUUID() } });
    expect(sentinel.status()).toBe(201);
    const { id: cMessage } = await sentinel.json();
    const cPage = await c.context.newPage();
    try {
      await cPage.goto('/');
      expect(await replayMessageIds(bPage, id - 1, id)).toEqual([id]);
      const observed = await replayMessageIds(cPage, id - 1, cMessage);
      expect(observed).toContain(cMessage);
      expect(observed).not.toContain(id);
    } finally {
      await cPage.close();
    }
  });
  await test.step('US-005 личное сообщение и группа сохраняются отдельно и доступны своим участникам', async () => {
    const directory = await (await a.api.get('/api/v1/people')).json() as { id: string; display_name: string }[];
    const director = directory.find(person => person.display_name === 'Директор');
    if (!director) throw new Error('В синтетическом контуре нужна учётная запись директора.');
    const aPage = await a.context.newPage();
    const text = 'Синтетическая групповая беседа ' + randomUUID();
    await aPage.goto('/');
    const result = await a.api.post('/api/v1/messages', {data: {recipientIds: [b.id, director.id], content: text}});
    expect(result.status(), result.ok() ? undefined : await result.text()).toBe(201);
    const { id: groupMessage } = await result.json();
    await aPage.getByRole('button', {name: /^Группа: (?:Директор, Исполнитель|Исполнитель, Директор)$/}).click();
    const option = bPage.getByRole('button', { name: /^Группа: (?:Директор, Назначающий|Назначающий, Директор)$/ });
    await expect(option).toContainText(text);
    await option.click();
    await expect(bPage.getByText(text, { exact: true })).toBeVisible();
    expect((await c.api.get(`/api/v1/messages/${groupMessage}`)).status()).toBe(404);
    expect((await c.api.get(`/api/v1/messages?conversation=${groupMessage}`)).status()).toBe(404);
    expect((await c.api.post('/api/v1/messages', { data: { replyTo: groupMessage, content: 'Чужая беседа' } })).status()).toBe(404);
    const group = await b.api.get(`/api/v1/messages?conversation=${groupMessage}`);
    expect(group.status()).toBe(200);
    expect(await group.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: groupMessage, content: text,
      conversation: expect.objectContaining({ participants: expect.arrayContaining(['Назначающий', 'Исполнитель', 'Директор']) })
    })]));
    await bPage.setViewportSize({ width: 390, height: 844 });
    await bPage.getByRole('button', { name: 'Назад к списку чатов' }).click();
    await expect(option).toBeVisible();
    await option.click();
    await expect(bPage.getByText(text, { exact: true })).toBeVisible();
    await expect(bPage.getByText(body, { exact: true })).toHaveCount(0);
    expect(await bPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const reply = 'Ответ в группу ' + randomUUID();
    const headers = { 'Idempotency-Key': randomUUID() };
    const data = { replyTo: groupMessage, content: reply };
    const sentReply = await b.api.post('/api/v1/messages', { headers, data });
    expect(sentReply.status()).toBe(201);
    expect(await (await b.api.post('/api/v1/messages', { headers, data })).json()).toEqual(await sentReply.json());
    expect((await b.api.post('/api/v1/messages', { headers, data: { ...data, content: 'Иной текст' } })).status()).toBe(409);
    await expect(aPage.getByText(reply, { exact: true })).toBeVisible();
    await bPage.getByRole('button', { name: 'Меню профиля' }).click();
    await bPage.getByRole('button', { name: 'Выйти', exact: true }).click();
    await bPage.getByLabel('Тестовая почта').fill('person-b@example.test');
    await bPage.getByLabel('Пароль').fill(local().E00_PERSON_B_PASSWORD);
    const formLogin = () => Promise.all([
      bPage.waitForResponse(item => item.url().endsWith('/api/v1/auth/login') && item.request().method() === 'POST'),
      bPage.getByRole('button', { name: 'Войти', exact: true }).click()
    ]).then(([item]) => item.status());
    let loginStatus = await formLogin();
    if (loginStatus === 429) {
      await delay(60_000);
      loginStatus = await formLogin();
    }
    expect(loginStatus).toBe(201);
    const back = bPage.getByRole('button', { name: 'Назад к списку чатов', exact: true });
    await expect(back).toBeVisible();
    await back.click();
    await bPage.getByRole('button', { name: 'Группы', exact: true }).click();
    await option.click();
    await expect(bPage.getByText(text, { exact: true })).toBeVisible();
    await expect(bPage.getByText(reply, { exact: true })).toHaveCount(1);
    expect((await a.api.post('/api/v1/messages', {
      data: { recipientIds: [b.id, randomUUID()], content: 'Проверка состава группы' }
    })).status()).toBe(404);
    expect((await a.api.post('/api/v1/messages', {
      data: { recipientIds: [b.id, b.id], content: 'Повторяющийся получатель' }
    })).status()).toBe(400);
    await aPage.close();
  });
  await bPage.close();
  console.log(`EN-002 message=${id} sender=${message.sender_id} C=404`);
});

test('EN-003 подтверждение и ключ идемпотентности ответа', async ({ browser, baseURL }) => {
  const a = await login(browser, 'A', baseURL!);
  const b = await login(browser, 'B', baseURL!);
  const director = await login(browser, 'DIRECTOR', baseURL!);
  const mail = await (await a.api.get('/api/v1/mail/articles')).json();
  const expected = [];
  for (const address of ['info@example.test', 'marketing@example.test']) {
    const subject = `E00 ${address.split('@')[0]} — синтетическое письмо`;
    const source = mail.find((item: { mailbox: string; subject: string }) =>
      item.mailbox === address && item.subject === subject);
    expect(source).toBeDefined();
    const key = randomUUID();
    const body = 'E00 ответ ' + key;
    const options = { headers: { 'Idempotency-Key': key }, data: { sourceId: source.id, body, confirmed: true } };
    expect((await a.api.post('/api/v1/mail/replies', { ...options, data: { ...options.data, confirmed: false } })).status()).toBe(400);
    expect((await b.api.post('/api/v1/mail/replies', options)).status()).toBe(404);
    const response = await a.api.post('/api/v1/mail/replies', options);
    expect(response.status()).toBe(201);
    const reply = await response.json();
    expect(reply.status).toBe('accepted');
    expect(await (await a.api.post('/api/v1/mail/replies', options)).json()).toEqual(reply);
    expect((await a.api.post('/api/v1/mail/replies', { ...options, data: { ...options.data, body: body + ' другой' } })).status()).toBe(409);
    expected.push({ from: address, body });
    expect(await (await director.api.get('/api/v1/mail/articles/' + source.id)).json()).toMatchObject({ canReply: true });
    const directorBody = 'E00 ответ директора ' + randomUUID();
    const directorOptions = { headers: { 'Idempotency-Key': randomUUID() }, data: { sourceId: source.id, body: directorBody, confirmed: true } };
    const directorAnswer = await director.api.post('/api/v1/mail/replies', directorOptions);
    expect(directorAnswer.status()).toBe(201);
    expect(await directorAnswer.json()).toMatchObject({ status: 'accepted' });
    expected.push({ from: address, body: directorBody });
  }
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/expected-replies.json', JSON.stringify(expected));
});

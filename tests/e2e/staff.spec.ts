import { expect, test as base, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const departments = '/api/v1/admin/departments';
const employees = '/api/v1/admin/employees';
const compose = ['--context', 'desktop-linux', 'compose', '-p', 'corp-e00', '--env-file', '.env',
  '--env-file', '.env.integration', '--env-file', '.env.runtime', '-f', 'compose.yaml', '-f', 'compose.real.yaml'];

type StorageState = Awaited<ReturnType<APIRequestContext['storageState']>>;
const test = base.extend<{}, { technicianState: StorageState }>({
  technicianState: [async ({ playwright }, use, worker) => {
    const site = new URL(worker.project.use.baseURL!);
    if (!['localhost', '127.0.0.1'].includes(site.hostname)) {
      await use({ cookies: [], origins: [] });
      return;
    }
    const env = parseEnv(readFileSync('.env.integration', 'utf8'));
    const session = await playwright.request.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } });
    try {
      expect((await session.post('/api/v1/auth/login', {
        data: { email: 'technician@example.test', password: env.E00_PERSON_TECH_PASSWORD }
      })).status()).toBe(201);
      await use(await session.storageState());
      await session.post('/api/v1/auth/logout');
    } finally {
      await session.dispose();
    }
  }, { scope: 'worker' }]
});

function docker(...args: string[]) {
  return execFileSync('docker', [...compose, ...args], { encoding: 'utf8', timeout: 25_000 }).trim();
}

function loseZulipCreateResponse() {
  docker('run', '--rm', '--no-deps', '-T', 'worker', 'node', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { processChatJobs } from './backend/dist/staff/chat-jobs.js';
    import { db } from './backend/dist/db.js';
    const actual = globalThis.fetch;
    let created = false;
    globalThis.fetch = async (input, options) => {
      const response = await actual(input, options);
      if (String(input).endsWith('/api/v1/users') && options?.method === 'POST' && response.ok) {
        created = true;
        await response.body?.cancel();
        throw new Error('В тесте потерян ответ после создания пользователя в Zulip.');
      }
      return response;
    };
    await processChatJobs();
    await db.end();
    assert.equal(created, true);
  `);
}

test('US-002 только техадмин читает и редактирует справочник подразделений', async ({ playwright, request, baseURL, technicianState }) => {
  const { origin, hostname } = new URL(baseURL!);
  test.skip(!['localhost', '127.0.0.1'].includes(hostname), 'Проверка использует синтетические записи локального стенда.');
  expect((await request.get(departments)).status()).toBe(401);

  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const admin = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin }, storageState: technicianState });
  const employee = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  try {
    expect((await employee.post('/api/v1/auth/login', {
      data: { email: 'person-a@example.test', password: env.E00_PERSON_A_PASSWORD }
    })).status()).toBe(201);

    const suffix = randomUUID().slice(0, 8);
    const name = `Тестовые операции ${suffix}`;
    const other = `Тестовая поддержка ${suffix}`;
    const missingEmployee = `/api/v1/users/${randomUUID()}/deactivate`;
    expect((await employee.post(missingEmployee)).status()).toBe(403);
    expect((await admin.post(missingEmployee)).status()).toBe(404);
    expect((await employee.get(departments)).status()).toBe(403);
    expect((await employee.post(departments, { data: { name } })).status()).toBe(403);
    expect((await admin.post(departments, {
      data: { name }, headers: { Origin: 'https://other.example.test' }
    })).status()).toBe(403);
    expect((await admin.post(departments, { data: { name: '  ' } })).status()).toBe(400);

    const created = await admin.post(departments, { data: { name: ` ${name} ` } });
    expect(created.status()).toBe(201);
    const department = await created.json();
    expect(department).toEqual({ id: expect.any(String), name });
    expect((await admin.post(departments, { data: { name: name.toUpperCase() } })).status()).toBe(409);
    expect((await admin.post(departments, { data: { name: other } })).status()).toBe(201);

    const rename = `${departments}/${department.id}/rename`;
    expect((await employee.post(rename, { data: { name: other } })).status()).toBe(403);
    expect((await admin.post(rename, { data: { name: other.toUpperCase() } })).status()).toBe(409);
    expect((await admin.post(`${departments}/${randomUUID()}/rename`, { data: { name } })).status()).toBe(404);
    const newName = `Тестовая смена ${suffix}`;
    const renamed = await admin.post(rename, { data: { name: newName } });
    expect(renamed.status()).toBe(201);
    expect(await renamed.json()).toEqual({ id: department.id, name: newName });

    const list = await admin.get(departments);
    expect(list.status()).toBe(200);
    expect(await list.json()).toEqual(expect.arrayContaining([
      { id: department.id, name: newName }, { id: expect.any(String), name: other }
    ]));
  } finally {
    await employee.post('/api/v1/auth/logout');
    await Promise.all([admin.dispose(), employee.dispose()]);
  }
});

test('US-002 создаёт сотрудника, восстанавливает Zulip и отзывает оба доступа', async ({ playwright, request, baseURL, technicianState }) => {
  const site = new URL(baseURL!);
  const port = process.env.PLATFORM_PORT ?? parseEnv(readFileSync('.env', 'utf8')).PLATFORM_PORT ?? '15173';
  test.skip(site.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(site.hostname) || site.port !== port,
    'Сценарий использует подготовленный локальный Docker-контур.');
  const options = { baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } };
  const admin = await playwright.request.newContext({ ...options, storageState: technicianState });
  const staff = await playwright.request.newContext(options);
  const suffix = randomUUID().slice(0, 10);
  const email = `staff-${suffix}@example.test`;
  const password = 'Aa9' + randomUUID();
  let stopped = false;
  let id: string | undefined;
  try {
    expect((await request.get(employees)).status()).toBe(401);
    const unit = async (label: string) => {
      const response = await admin.post(departments, { data: { name: `${label} ${suffix}` } });
      expect(response.status()).toBe(201);
      return (await response.json()).id as string;
    };
    const first = await unit('Тестовый отдел');
    const second = await unit('Тестовая поддержка');
    const record = { email, password, display_name: 'Тестовый сотрудник', department_id: first, role: 'employee' };
    expect((await admin.post(employees, { data: { ...record, role: 'director' } })).status()).toBe(400);

    docker('stop', 'worker');
    stopped = true;
    const created = await admin.post(employees, { data: record });
    expect(created.status()).toBe(201);
    const entry = await created.json();
    expect(entry).toMatchObject({ email, role: 'employee', department_id: first, active: true, chat_status: 'pending' });
    expect(entry).not.toHaveProperty('password_hash');
    id = entry.id;
    expect((await admin.post(employees, { data: record })).status()).toBe(409);

    const liveSession = await staff.post('/api/v1/auth/login', { data: { email, password } });
    expect(liveSession.status()).toBe(201);
    expect((await staff.get(employees)).status()).toBe(403);
    expect((await staff.post(`${employees}/${id}/update`, { data: {
      display_name: record.display_name, department_id: second, role: 'head'
    } })).status()).toBe(403);

    const load = async () => {
      const response = await admin.get(employees);
      expect(response.status()).toBe(200);
      return (await response.json()).find((item: { id: string }) => item.id === id);
    };
    docker('run', '--rm', '--no-deps', '-T', '-e', 'ZULIP_ORIGIN=https://127.0.0.1:1', 'worker',
      'node', '--input-type=module', '-e',
      "import { processChatJobs } from './backend/dist/staff/chat-jobs.js'; import { db } from './backend/dist/db.js'; await processChatJobs(); await db.end();");
    expect((await load()).chat_status).toBe('prepare_failed');
    expect((await admin.post(`${employees}/${id}/retry-chat`)).status()).toBe(201);
    loseZulipCreateResponse();
    expect((await load()).chat_status).toBe('prepare_failed');
    const retries = await Promise.all([admin.post(`${employees}/${id}/retry-chat`), admin.post(`${employees}/${id}/retry-chat`)]);
    for (const response of retries) expect(response.status()).toBe(201);
    expect((await load()).chat_status).toBe('pending');
    docker('start', 'worker');
    stopped = false;

    await expect.poll(async () => (await load()).chat_status, { timeout: 45_000 }).toBe('ready');
    const updated = await admin.post(`${employees}/${id}/update`, {
      data: { display_name: 'Тестовый руководитель', department_id: second, role: 'head' }
    });
    expect(updated.status()).toBe(201);
    expect(await updated.json()).toMatchObject({ department_id: second, role: 'head', email });
    const mail = await staff.get('/api/v1/mail/articles');
    expect(mail.status()).toBe(200);
    expect(await mail.json()).toEqual([]);
    const tasks = await staff.get('/api/v1/tasks');
    expect(tasks.status()).toBe(200);
    expect(await tasks.json()).toEqual([]);
    const chat = await staff.get('/api/v1/messages');
    expect(chat.status()).toBe(200);

    const encrypted = docker('exec', '-T', 'worker', 'node', '--input-type=module', '-e',
      "import { db } from './backend/dist/db.js'; const {rows} = await db.query('SELECT email, credential, external_id FROM zulip_identity WHERE user_id = $1', [process.argv[1]]); console.log(JSON.stringify(rows[0])); await db.end();", id!);
    const identity = JSON.parse(encrypted);
    expect(identity.external_id).toBeTruthy();
    expect((await admin.post(`/api/v1/users/${id}/deactivate`)).status()).toBe(201);
    expect((await staff.get('/api/v1/me')).status()).toBe(401);
    expect((await staff.post('/api/v1/auth/login', { data: { email, password } })).status()).toBe(401);
    await expect.poll(async () => (await load()).chat_status, { timeout: 45_000 }).toBe('revoked');
    expect(docker('exec', '-T', 'worker', 'node', '--input-type=module', '-e',
      "import { unseal } from './backend/dist/auth/crypto.js'; const [id, email, sealed] = process.argv.slice(1); const response = await fetch(process.env.ZULIP_ORIGIN + '/api/v1/users/me', {headers:{Authorization:'Basic ' + Buffer.from(email + ':' + unseal(sealed,id)).toString('base64')}}); console.log(response.status);",
      id!, identity.email, identity.credential)).toMatch(/^(401|403)$/);

    docker('stop', 'worker');
    stopped = true;
    const interruptedEmail = `blocked-${suffix}@example.test`;
    const interrupted = await admin.post(employees, { data: { ...record, email: interruptedEmail } });
    expect(interrupted.status()).toBe(201);
    id = (await interrupted.json()).id;
    loseZulipCreateResponse();
    expect((await load()).chat_status).toBe('prepare_failed');
    expect((await admin.post(`/api/v1/users/${id}/deactivate`)).status()).toBe(201);
    expect((await load()).chat_status).toBe('revoking');
    docker('start', 'worker');
    stopped = false;
    await expect.poll(async () => (await load()).chat_status, { timeout: 45_000 }).toBe('revoked');
    expect(docker('exec', '-T', 'worker', 'node', '--input-type=module', '-e',
      "import { provisioner, zulip } from './backend/dist/integrations/zulip/client.js'; const { members } = await zulip('users', provisioner()); console.log(members.find(member => (member.delivery_email || member.email) === process.argv[1])?.is_active);",
      interruptedEmail)).toBe('false');

    id = randomUUID();
    const lateEmail = `late-${suffix}@example.test`;
    docker('exec', '-T', 'worker', 'node', '--input-type=module', '-e', `
      import { db } from './backend/dist/db.js';
      import { hashPassword } from './backend/dist/auth/crypto.js';
      import { randomUUID } from 'node:crypto';
      const [id, email] = process.argv.slice(1);
      await db.query('INSERT INTO app_user (id, email, password_hash, display_name) VALUES ($1, $2, $3, $4)',
        [id, email, await hashPassword(randomUUID()), 'Тестовая запись E00']);
      await db.end();
    `, id, lateEmail);
    expect((await admin.post(`/api/v1/users/${id}/deactivate`)).status()).toBe(201);
    docker('exec', '-T', 'worker', 'node', '--input-type=module', '-e', `
      import { provision, provisioner, zulipUserPassword } from './backend/dist/integrations/zulip/client.js';
      import { db } from './backend/dist/db.js';
      const [id, email] = process.argv.slice(1);
      await provision(id, email, 'Тестовая запись E00', zulipUserPassword(email), provisioner());
      await db.end();
    `, id, lateEmail);
    await expect.poll(() => docker('exec', '-T', 'worker', 'node', '--input-type=module', '-e',
      "import { provisioner, zulip } from './backend/dist/integrations/zulip/client.js'; const { user } = await zulip('users/' + process.argv[1], provisioner()); console.log(user.is_active);",
      lateEmail), { timeout: 15_000 }).toBe('false');
  } finally {
    if (stopped) docker('start', 'worker');
    if (id) await admin.post(`/api/v1/users/${id}/deactivate`);
    await Promise.all([admin.dispose(), staff.dispose()]);
  }
});

test('US-002 отклоняет некорректный адрес до создания сотрудника', async ({ playwright, baseURL, technicianState }) => {
  const { origin, hostname } = new URL(baseURL!);
  test.skip(!['localhost', '127.0.0.1'].includes(hostname), 'Проверка использует синтетические записи локального стенда.');
  const headers = { Origin: origin };
  const request = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: headers, storageState: technicianState });
  const suffix = randomUUID().slice(0, 10);
  const unit = await request.post(departments, { headers, data: { name: `Проверка адреса ${suffix}` } });
  expect(unit.status()).toBe(201);
  const record = {
    display_name: 'Тестовая проверка адреса', department_id: (await unit.json()).id,
    role: 'employee', password: 'Aa9' + randomUUID()
  };
  try {
    for (const local of [`test..${suffix}`, `test-${suffix}.`, 'a'.repeat(65 - suffix.length) + suffix]) {
      const email = local + '@example.test';
      const response = await request.post(employees, { headers, data: { ...record, email } });
      if (response.status() === 201) {
        await request.post(`/api/v1/users/${(await response.json()).id}/deactivate`, { headers });
      }
      expect(response.status(), 'Некорректный адрес должен отклоняться до записи').toBe(400);
      const list = await request.get(employees);
      expect(list.status()).toBe(200);
      expect(await list.json()).not.toContainEqual(expect.objectContaining({ email }));
    }
  } finally {
    await request.dispose();
  }
});

test('US-002 техадмин ведёт сотрудников через настройки профиля', async ({ page, baseURL, technicianState }) => {
  const site = new URL(baseURL!);
  test.skip(!['localhost', '127.0.0.1'].includes(site.hostname), 'Проверка использует синтетические записи локального стенда.');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addCookies(technicianState.cookies);
  await page.goto('/');
  await page.getByRole('button', { name: 'Открыть меню' }).click();
  const drawer = page.getByRole('dialog', { name: 'Разделы платформы' });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Сотрудники', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Меню профиля' }).click();
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Настройки' })).toBeVisible();
  await page.getByRole('button', { name: 'Подразделения', exact: true }).click();
  const suffix = randomUUID().slice(0, 10);
  const first = `Тестовые операции ${suffix}`;
  const second = `Тестовая поддержка ${suffix}`;
  const email = `ui-${suffix}@example.test`;
  let url: string | undefined;
  try {
    for (const name of [first, second]) {
      await page.getByRole('button', { name: 'Добавить подразделение' }).click();
      await page.getByLabel('Название подразделения').fill(name);
      await page.getByRole('button', { name: 'Сохранить подразделение' }).click();
      await expect(page.getByText(name, { exact: true })).toBeVisible();
    }
    await page.getByRole('button', { name: 'Учётные записи' }).click();
    await page.getByRole('button', { name: 'Добавить сотрудника' }).click();
    await page.getByLabel('Имя и фамилия').fill('Тестовый сотрудник экрана');
    await page.getByLabel('Тестовая почта').fill(email);
    await page.getByLabel('Начальный пароль').fill('Aa9' + randomUUID());
    const newDepartment = page.getByLabel('Подразделение', { exact: true });
    await expect(newDepartment).toBeVisible();
    await newDepartment.selectOption({ label: first });
    const saved = page.waitForResponse(response => response.url().endsWith(employees) && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Создать сотрудника' }).click();
    const response = await saved;
    expect(response.status()).toBe(201);
    url = '/api/v1/users/' + (await response.json()).id + '/deactivate';
    const card = page.getByRole('region', { name: 'Карточка сотрудника' });
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { name: 'Тестовый сотрудник экрана' })).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await card.getByLabel('Подразделение', { exact: true }).selectOption({ label: second });
    await card.getByLabel('Утверждённая роль').selectOption({ label: 'Руководитель подразделения' });
    await page.getByRole('button', { name: 'Сохранить сотрудника' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Изменения сотрудника сохранены' })).toBeVisible();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Заблокировать учётную запись' }).click();
    await expect(card.getByText('Заблокирована', { exact: true })).toBeVisible();
    await expect(card.getByText('Доступ отозван', { exact: true })).toBeVisible({ timeout: 45_000 });
  } finally {
    if (url) await page.request.post(url, { headers: { Origin: site.origin } });
  }
});

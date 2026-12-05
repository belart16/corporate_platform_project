import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const email = 'person-a@example.test';
const protectedPaths = ['/me', '/messages', '/mail/articles', '/tasks', '/notifications'];

test.beforeEach(({ baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(!['http:', 'https:'].includes(site.protocol) || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Синтетические учётные записи используются на локальном стенде.');
});

async function signIn(page: Page, person: 'A' | 'B' = 'A') {
  const credentials = parseEnv(readFileSync('.env.integration', 'utf8'));
  await page.getByLabel('Тестовая почта').fill(`person-${person.toLowerCase()}@example.test`);
  const password = credentials[`E00_PERSON_${person}_PASSWORD`];
  await page.getByLabel('Пароль').fill(password);
  const login = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/auth/login');
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  const response = await login;
  expect(response.status()).toBe(201);
  return response.json();
}

async function sessionCookie(page: Page) {
  const cookies = await page.context().cookies(page.url());
  const session = cookies.find(cookie => ['e00_session', '__Host-e00_session'].includes(cookie.name));
  if (!session) throw new Error('В браузере нет cookie сессии.');
  expect(session.httpOnly).toBe(true);
  expect(session.sameSite).toBe('Strict');
  expect(session.secure).toBe(new URL(page.url()).protocol === 'https:');
  return session;
}

test('US-001 один вход открывает профиль, чаты, почту и поручения', async ({ page, request }) => {
  await page.goto('/');
  const profile = await signIn(page);
  expect(profile).toEqual({ id: expect.any(String), email, display_name: 'Назначающий',
    session_expires_at: expect.any(String), can_manage_staff: false, can_manage_permissions: false });
  expect(Date.parse(profile.session_expires_at)).toBeGreaterThan(Date.now());
  const session = await sessionCookie(page);
  await page.getByRole('button', { name: 'Профиль', exact: true }).click();
  const ownProfile = page.getByRole('region', { name: 'Профиль' });
  await expect(ownProfile.getByText(email, { exact: true })).toBeVisible();
  await expect(ownProfile.locator('time')).toHaveAttribute('datetime', profile.session_expires_at);

  const routes = [['Чаты', '/messages'], ['Входящая почта', '/mail/articles'], ['Поручения', '/tasks']];
  const navigation = page.getByRole('navigation', { name: 'Разделы' });
  for (const [section, path] of routes) {
    const loaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1' + path);
    await navigation.getByRole('button', { name: section, exact: true }).click();
    expect((await loaded).status()).toBe(200);
    await expect(page.getByRole('heading', { name: section, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Войти', exact: true })).toHaveCount(0);
  }
  const restored = await page.reload();
  expect(restored?.ok()).toBe(true);
  await page.getByRole('button', { name: 'Профиль', exact: true }).click();
  await expect(ownProfile.getByText(email, { exact: true })).toBeVisible();
  const profileResponse = await page.request.get('/api/v1/me');
  expect(await profileResponse.json()).toEqual(profile);

  const cookie = { Cookie: session.name + '=' + session.value };
  const foreign = { ...cookie, Origin: 'https://other.example.test' };
  const forbidden = await request.post('/api/v1/auth/logout', { headers: foreign });
  expect(forbidden.status()).toBe(403);
  expect((await request.get('/api/v1/me', { headers: cookie })).status()).toBe(200);

  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
  await expect(navigation).toHaveCount(0);
  for (const path of [...protectedPaths, '/events']) {
    expect((await request.get('/api/v1' + path, { headers: cookie })).status()).toBe(401);
  }
});

test('US-001 истечение серверной сессии возвращает к форме входа', async ({ page, request, baseURL }) => {
  const site = new URL(baseURL!);
  const localPort = process.env.PLATFORM_PORT ?? parseEnv(readFileSync('.env', 'utf8')).PLATFORM_PORT ?? '15173';
  test.skip(site.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(site.hostname) || site.port !== localPort,
    'Истечение проверяется на подготовленном локальном контуре corp-e00.');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await signIn(page);
  const session = await sessionCookie(page);
  const profileButton = page.getByRole('button', { name: 'Профиль', exact: true });
  await expect(profileButton).toBeVisible();
  await profileButton.click();
  await expect(page.getByRole('region', { name: 'Профиль' }).getByText(email, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  const hash = createHash('sha256').update(session.value).digest('hex');
  const updated = execFileSync('docker', [
    '--context', 'desktop-linux', 'compose', '-p', 'corp-e00', '--env-file', '.env',
    '--env-file', '.env.integration', '--env-file', '.env.runtime', '-f', 'compose.yaml', '-f', 'compose.real.yaml',
    'exec', '-T', 'db', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'platform', '-d', 'platform'
  ], {
    encoding: 'utf8', timeout: 15_000,
    input: `UPDATE app_session SET expires_at = now() - interval '1 second' WHERE token_hash = '${hash}' RETURNING 1;\n`
  });
  expect(updated.trim()).toBe('1');

  const cookie = { Cookie: session.name + '=' + session.value };
  for (const path of [...protectedPaths, '/events']) {
    expect((await request.get('/api/v1' + path, { headers: cookie })).status()).toBe(401);
  }
  await expect(page.getByRole('alert')).toHaveText('Сессия завершилась. Войдите снова.');
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await expect(page.getByText('Назначающий', { exact: true })).toHaveCount(0);
  expect((await request.post('/api/v1/auth/logout', { headers: { ...cookie, Origin: site.origin } })).status()).toBe(201);

  await signIn(page);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: 'Профиль', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Профиль' }).getByText(email, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
});

test('US-001 открытые вкладки синхронизируют вход и выход', async ({ context, page }) => {
  const peer = await context.newPage();
  await Promise.all([page.goto('/'), peer.goto('/')]);
  const peerLogin = peer.getByRole('button', { name: 'Войти', exact: true });
  const peerProfile = peer.getByRole('button', { name: 'Профиль', exact: true });
  await expect(peerLogin).toBeVisible();

  await signIn(page);
  await expect(peerProfile).toBeVisible();
  await peerProfile.click();
  await expect(peer.getByRole('region', { name: 'Профиль' }).getByText(email, { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(peerLogin).toBeVisible();
  await expect(peer.getByRole('navigation')).toHaveCount(0);
  await expect(peer.getByText(email, { exact: true })).toHaveCount(0);

  await signIn(peer, 'B');
  await page.getByRole('button', { name: 'Профиль', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Профиль' })
    .getByText('person-b@example.test', { exact: true })).toBeVisible();
  await expect(page.getByText(email, { exact: true })).toHaveCount(0);
  await peer.getByRole('button', { name: 'Выйти', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
});

test('US-001 смена учётной записи отзывает прежнюю сессию браузера', async ({ page, request }) => {
  await page.goto('/');
  await signIn(page);
  const old = await sessionCookie(page);
  const cookie = { Cookie: old.name + '=' + old.value };
  const origin = new URL(page.url()).origin;
  const headers = { Origin: origin };
  const credentials = parseEnv(readFileSync('.env.integration', 'utf8'));
  const newEmail = 'person-b@example.test';
  try {
    const independent = await request.post('/api/v1/auth/login', {
      headers, data: { email, password: credentials.E00_PERSON_A_PASSWORD }
    });
    expect(independent.status()).toBe(201);
    const login = await page.request.post('/api/v1/auth/login', {
      headers, data: { email: newEmail, password: credentials.E00_PERSON_B_PASSWORD }
    });
    expect(login.status()).toBe(201);
    const profile = await page.request.get('/api/v1/me');
    expect(await profile.json()).toMatchObject({ email: newEmail });
    expect((await request.get('/api/v1/me', { headers: cookie })).status()).toBe(401);
    const independentProfile = await request.get('/api/v1/me');
    expect(independentProfile.status()).toBe(200);
    expect(await independentProfile.json()).toMatchObject({ email });
  } finally {
    await page.request.post('/api/v1/auth/logout', { headers });
    await request.post('/api/v1/auth/logout', { headers });
    await request.post('/api/v1/auth/logout', { headers: { ...cookie, Origin: origin } });
  }
});

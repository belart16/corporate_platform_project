import { expect, test, type APIRequestContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const endpoint = '/api/v1/permissions';

test('US-003 / US-004 директор делегирует выдачу и отзывает её в той же сессии', async ({ browser, playwright, request, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || site.port !== (process.env.PLATFORM_PORT ?? '15173') || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Проверка использует синтетические записи локального corp-e00.');
  expect((await request.get(endpoint)).status()).toBe(401);

  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const director = await playwright.request.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } });
  const delegate = await playwright.request.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } });
  const recipient = await playwright.request.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } });
  const tech = await playwright.request.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } });
  let browserContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  let delegateContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  const departmentId = randomUUID();
  const otherDepartmentId = randomUUID();
  const delegateId = randomUUID();
  const recipientId = randomUUID();
  const outsiderId = randomUUID();
  const unassignedId = randomUUID();
  const taskId = randomUUID();
  const otherTaskId = randomUUID();
  const password = randomUUID();
  const email = (id: string) => `acl-${id}@example.test`;
  const compose = ['--context', 'desktop-linux', 'compose', '-p', 'corp-e00', '--env-file', '.env',
    '--env-file', '.env.integration', '--env-file', '.env.runtime', '-f', 'compose.yaml', '-f', 'compose.real.yaml'];
  function fixture(sql: string, sourceId?: string, previousDepartmentId?: string | null) {
    return execFileSync('docker', [...compose, 'exec', '-T', 'worker', 'node', '--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { db, transaction } from './backend/dist/db.js';
      import { hashPassword } from './backend/dist/auth/crypto.js';
      const { departments, users, password, tasks, sourceId, previousDepartmentId } = JSON.parse(readFileSync(0, 'utf8'));
      try { await transaction(async client => { ${sql} }); } finally { await db.end(); }
    `], { encoding: 'utf8', input: JSON.stringify({ departments: [departmentId, otherDepartmentId], password, sourceId, previousDepartmentId,
      tasks: [[taskId, recipientId, departmentId], [otherTaskId, outsiderId, otherDepartmentId]], users: [
      [delegateId, email(delegateId), departmentId, 'head'], [recipientId, email(recipientId), departmentId, 'employee'],
      [outsiderId, email(outsiderId), otherDepartmentId, 'employee'], [unassignedId, email(unassignedId), null, 'employee']
    ] }), timeout: 25_000 });
  }
  const login = async (api: APIRequestContext, email: string, password: string) => {
    expect((await api.post('/api/v1/auth/login', { data: { email, password } })).status()).toBe(201);
  };

  try {
    fixture(`
      for (const id of departments) await client.query('INSERT INTO department (id, name) VALUES ($1, $2)', [id, 'T-012 ' + id]);
      const hash = await hashPassword(password);
      for (const [id, email, department, role] of users) await client.query(
        'INSERT INTO app_user (id, email, password_hash, display_name, department_id, staff_role) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, email, hash, 'Проверка T-012', department, role]);
    `);
    await login(director, 'director@example.test', env.E00_PERSON_DIRECTOR_PASSWORD);
    await login(tech, 'technician@example.test', env.E00_PERSON_TECH_PASSWORD);
    await login(delegate, email(delegateId), password);
    await login(recipient, email(recipientId), password);
    expect((await tech.get(endpoint)).status()).toBe(403);
    expect((await delegate.get(endpoint)).status()).toBe(403);

    await test.step('охват справочника меняют директор и техадмин независимо от бизнес-прав', async () => {
      const path = `/api/v1/contact-scope/${delegateId}`;
      const shown = { departmentId: otherDepartmentId, visible: true };
      expect((await recipient.get(path)).status()).toBe(403);
      expect((await delegate.post(path, { data: shown })).status()).toBe(403);
      const contacts = async (api: APIRequestContext) => {
        const response = await api.get('/api/v1/people');
        expect(response.status()).toBe(200);
        return (await response.json() as { id: string }[]).map(person => person.id);
      };
      expect(await contacts(delegate)).toContain(recipientId);
      expect(await contacts(delegate)).not.toContain(outsiderId);
      expect(await contacts(director)).toContain(outsiderId);
      expect(await contacts(tech)).toEqual([]);
      const unassigned = await playwright.request.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } });
      try {
        await login(unassigned, email(unassignedId), password);
        expect(await contacts(unassigned)).toEqual([unassignedId]);
      } finally { await unassigned.dispose(); }
      expect((await director.get(path)).status()).toBe(200);
      expect((await director.post(path, { data: shown })).status()).toBe(201);
      expect(await contacts(delegate)).toContain(outsiderId);
      expect((await tech.post(path, { data: { ...shown, visible: false } })).status()).toBe(201);
      expect(await contacts(delegate)).not.toContain(outsiderId);
      expect((await tech.get(endpoint)).status()).toBe(403);
    });

    await test.step('охват запрещает новый личный контакт и сохраняет доступ к прежней переписке', async () => {
      const sender = await playwright.request.newContext({ baseURL: site.origin, extraHTTPHeaders: { Origin: site.origin } });
      try {
        await login(sender, 'person-a@example.test', env.E00_PERSON_A_PASSWORD);
        const { id: senderId } = await (await sender.get('/api/v1/me')).json();
        const { id: targetId, department_id: previousDepartmentId } = JSON.parse(fixture(`
          const { rows: [target] } = await client.query(
            "SELECT id, department_id FROM app_user WHERE email = 'person-b@example.test' AND active FOR UPDATE"
          );
          await client.query('UPDATE app_user SET department_id = $1 WHERE id = $2', [departments[1], target.id]);
          console.log(JSON.stringify(target));
        `)) as { id: string; department_id: string | null };
        const path = `/api/v1/contact-scope/${senderId}`;
        const scope = { departmentId: otherDepartmentId, visible: true };
        const direct = `/api/v1/chat/direct/${targetId}`;
        const send = { recipientId: targetId, content: 'Проверка охвата ' + randomUUID() };
        try {
          expect((await sender.get(direct)).status()).toBe(404);
          expect((await sender.post('/api/v1/messages', { data: send })).status()).toBe(404);
          expect((await director.post(path, { data: scope })).status()).toBe(201);
          const opened = await sender.get(direct);
          expect(opened.status()).toBe(200);
          const prior = await opened.json();
          expect(prior === null || Number.isSafeInteger(prior.id)).toBe(true);
          const sent = await sender.post('/api/v1/messages', { data: send });
          expect(sent.status()).toBe(201);
          const { id: anchor } = await sent.json();
          expect((await tech.post(path, { data: { ...scope, visible: false } })).status()).toBe(201);
          expect((await sender.get(direct)).status()).toBe(404);
          expect((await sender.get(`/api/v1/messages/${anchor}`)).status()).toBe(200);
          expect((await sender.post('/api/v1/messages', {
            data: { replyTo: anchor, content: 'Ответ после отзыва охвата ' + randomUUID() }
          })).status()).toBe(201);
        } finally {
          try { await director.post(path, { data: { ...scope, visible: false } }); }
          finally {
            fixture(`
              await client.query("UPDATE app_user SET department_id = $1 WHERE email = 'person-b@example.test'",
                [previousDepartmentId]);
            `, undefined, previousDepartmentId);
          }
        }
      } finally { await sender.dispose(); }
    });

    const catalog = await director.get(endpoint);
    expect(catalog.status()).toBe(200);
    const { mailboxes, grants } = await catalog.json() as {
      mailboxes: { group_id: string; address: string }[];
      grants: { id: string; user_id: string; operation: string; revoked_at: string | null }[];
    };
    const directorId = (await (await director.get('/api/v1/me')).json()).id;
    const directorGrant = grants.find(entry => entry.user_id === directorId && entry.operation === 'mail_read' && !entry.revoked_at);
    expect(directorGrant).toBeDefined();
    const groupId = mailboxes.find(box => box.address === 'info@example.test')!.group_id;
    const otherGroup = mailboxes.find(box => box.address === 'marketing@example.test')!.group_id;
    const scope = { userId: delegateId, operation: 'mail_read', departmentId, groupId };
    const grant = { userId: recipientId, operation: 'mail_read', groupId };
    expect((await tech.post(`${endpoint}/grants`, { data: grant })).status()).toBe(403);
    browserContext = await browser.newContext({ baseURL: site.origin, storageState: await director.storageState() });
    const directorPage = await browserContext.newPage();
    await directorPage.goto('/');
    const directorAccount = directorPage.getByRole('button', { name: 'Меню профиля' });
    await directorAccount.click();
    await directorPage.getByRole('button', { name: 'Настройки', exact: true }).click();
    await expect(directorPage.getByRole('checkbox', { name: 'Закрепить меню на широком экране' })).toBeVisible();
    await expect(directorPage.getByRole('button', { name: 'Учётные записи' })).toHaveCount(0);
    await directorPage.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Сотрудники' }).click();
    await directorPage.getByRole('list', { name: 'Справочник сотрудников' })
      .getByRole('button').filter({ hasText: email(delegateId) }).click();
    const rights = directorPage.getByRole('button', { name: 'Права доступа', exact: true });
    await rights.click();
    const contactScope = directorPage.getByText('Видимость справочника', { exact: true });
    await contactScope.click();
    const additionalDepartment = directorPage.getByRole('checkbox', { name: 'T-012 ' + otherDepartmentId });
    await expect(additionalDepartment).toBeVisible();
    expect((await additionalDepartment.boundingBox())!.width).toBeLessThan(40);
    await contactScope.click();
    await directorPage.getByRole('button', { name: 'Делегировать выдачу прав' }).click();
    await directorPage.getByLabel('Подразделение получателей').selectOption(departmentId);
    await directorPage.getByLabel('Общий ящик').selectOption(groupId);
    await directorPage.getByRole('button', { name: 'Сохранить полномочие' }).click();
    await expect(directorPage.getByRole('status')).toHaveText('Полномочие делегировано');
    const delegateCatalog = await delegate.get(endpoint);
    expect(delegateCatalog.status()).toBe(200);
    delegateContext = await browser.newContext({ baseURL: site.origin, storageState: await delegate.storageState() });
    const delegatePage = await delegateContext.newPage();
    await delegatePage.goto('/');
    const delegateNavigation = delegatePage.getByRole('navigation', { name: 'Разделы' });
    await delegateNavigation.getByRole('button', { name: 'Сотрудники', exact: true }).click();
    await delegatePage.getByRole('button', { name: 'Делегированные права', exact: true }).click();
    await expect(delegatePage.getByRole('heading', { name: 'Права доступа' })).toBeVisible();
    await expect(delegatePage.getByRole('button', { name: 'Учётные записи' })).toHaveCount(0);
    expect((await delegateCatalog.json()).people).not.toContainEqual(expect.objectContaining({ id: outsiderId }));
    expect((await delegate.get(`/api/v1/contact-scope/${recipientId}`)).status()).toBe(403);
    expect((await delegate.post(`${endpoint}/delegations`, { data: { ...scope, userId: recipientId } })).status()).toBe(403);
    for (const data of [{ ...grant, userId: delegateId }, { ...grant, userId: outsiderId }, { ...grant, userId: directorId },
      { ...grant, groupId: otherGroup }, { ...grant, operation: 'mail_reply' }]) {
      expect((await delegate.post(`${endpoint}/grants`, { data })).status()).toBe(403);
    }
    expect((await delegate.post(`${endpoint}/grants/${directorGrant!.id}/revoke`)).status()).toBe(404);

    const attested = await delegate.post(`${endpoint}/grants`, { data: grant });
    expect(attested.status()).toBe(201);
    const firstGrant = (await attested.json()).id;
    const repeated = await delegate.post(`${endpoint}/grants`, { data: grant });
    expect(await repeated.json()).toMatchObject({ id: firstGrant });
    const articles = '/api/v1/mail/articles';
    const visible = await recipient.get(articles);
    expect(visible.status()).toBe(200);
    const items = await visible.json() as { id: string; mailbox: string; subject: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(new Set(items.map(item => item.mailbox))).toEqual(new Set(['info@example.test']));
    const source = items.find(item => item.subject === 'E00 info — синтетическое письмо');
    if (!source) throw new Error('В info@example.test требуется исходное письмо E00.');
    const articleUrl = `${articles}/${source.id}`;
    const body = 'US-003 синтетический ответ ' + randomUUID();
    const reply = { headers: { 'Idempotency-Key': randomUUID() }, data: { sourceId: source.id, body, confirmed: true } };
    expect((await recipient.post('/api/v1/mail/replies', reply)).status()).toBe(404);

    const replyGrant = await director.post(`${endpoint}/grants`, { data: { ...grant, operation: 'mail_reply' } });
    expect(replyGrant.status()).toBe(201);
    const replyId = (await replyGrant.json()).id;
    const sent = await recipient.post('/api/v1/mail/replies', reply);
    expect(sent.status()).toBe(201);
    expect(await sent.json()).toMatchObject({ status: 'accepted' });
    mkdirSync('test-results', { recursive: true });
    writeFileSync('test-results/expected-us003-replies.json', JSON.stringify([{ from: source.mailbox, body }]));
    expect((await director.post(`${endpoint}/grants/${replyId}/revoke`)).status()).toBe(201);
    expect((await recipient.post('/api/v1/mail/replies', reply)).status()).toBe(404);
    expect((await recipient.get(articleUrl)).status()).toBe(200);

    const parallel = await director.post(`${endpoint}/grants`, { data: grant });
    expect(parallel.status()).toBe(201);
    const parallelId = (await parallel.json()).id;
    expect((await delegate.post(`${endpoint}/grants/${parallelId}/revoke`)).status()).toBe(404);
    expect((await delegate.post(`${endpoint}/grants/${firstGrant}/revoke`)).status()).toBe(201);
    expect((await recipient.get(articleUrl)).status()).toBe(200);
    expect((await director.post(`${endpoint}/grants/${parallelId}/revoke`)).status()).toBe(201);
    expect(await (await recipient.get(articles)).json()).toEqual([]);

    const reassigned = await delegate.post(`${endpoint}/grants`, { data: grant });
    expect(reassigned.status()).toBe(201);
    const secondGrant = (await reassigned.json()).id;
    await directorPage.getByRole('button', { name: 'Отозвать', exact: true }).click();
    await directorPage.getByRole('button', { name: 'Подтвердить отзыв' }).click();
    await expect(directorPage.getByRole('status')).toHaveText('Назначение отозвано');
    expect((await delegate.get(endpoint)).status()).toBe(403);
    expect(await (await delegate.get('/api/v1/me')).json()).toMatchObject({ can_manage_permissions: false });
    await expect(delegateNavigation.getByRole('button', { name: 'Сотрудники', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(delegatePage.getByRole('button', { name: 'Делегированные права' })).toHaveCount(0);
    await expect(delegatePage.getByRole('heading', { name: 'Права доступа' })).toHaveCount(0);
    expect((await delegate.post(`${endpoint}/grants/${secondGrant}/revoke`)).status()).toBe(403);
    expect((await recipient.get(articleUrl)).status()).toBe(200);
    expect((await director.post(`${endpoint}/grants/${secondGrant}/revoke`)).status()).toBe(201);
    expect((await recipient.get(articleUrl)).status()).toBe(404);

    const dormant = await director.post(`${endpoint}/grants`, { data: { ...grant, operation: 'mail_reply' } });
    expect(dormant.status()).toBe(201);
    const dormantId = (await dormant.json()).id;
    const currentCatalog = await director.get(endpoint);
    expect(currentCatalog.status()).toBe(200);
    expect((await currentCatalog.json()).grants).toContainEqual(expect.objectContaining({ id: dormantId, applicable: false }));
    expect((await recipient.post('/api/v1/mail/replies', reply)).status()).toBe(404);

    const original = await director.get(articleUrl);
    expect(original.status()).toBe(200);
    const { files } = await original.json() as { files: { id: number; filename: string }[] };
    expect(files).toHaveLength(2);
    const [shared, hidden] = files;
    const material = await director.post(`${endpoint}/grants`, {
      data: { ...grant, operation: 'mail_material', sourceId: source.id, attachmentIds: [shared.id] }
    });
    expect(material.status()).toBe(201);
    const materialId = (await material.json()).id;
    expect(await (await recipient.get(articles)).json()).toEqual([]);
    const chosen = await recipient.get(articleUrl);
    expect(chosen.status()).toBe(200);
    expect(await chosen.json()).toMatchObject({ files: [shared], canReply: false, canAssign: false });
    expect((await recipient.get(`${articleUrl}/files/${shared.id}`)).status()).toBe(200);
    expect((await recipient.get(`${articleUrl}/files/${hidden.id}`)).status()).toBe(404);
    expect((await director.post(`${endpoint}/grants/${materialId}/revoke`)).status()).toBe(201);
    expect((await recipient.get(articleUrl)).status()).toBe(404);

    fixture(`
      for (const [id, user, department] of tasks) await client.query(
        'INSERT INTO task (id, creator_id, assignee_id, source_id, instruction, due_at, attachment_ids, request_key, request_hash, department_id) ' +
        'VALUES ($1, $2, $2, $3, $4, now(), $5, $1, $4, $6)', [id, user, sourceId, 'T-012', [], department]);
    `, source.id);
    const supervision = await director.post(`${endpoint}/grants`, {
      data: { userId: delegateId, departmentId, operation: 'department_tasks' }
    });
    expect(supervision.status()).toBe(201);
    const managementId = (await supervision.json()).id;
    const ownDepartment = await delegate.get('/api/v1/tasks');
    expect(ownDepartment.status()).toBe(200);
    expect(await ownDepartment.json()).toMatchObject([{ id: taskId, source_id: null }]);
    const visibleTask = await delegate.get(`/api/v1/tasks/${taskId}`);
    expect(visibleTask.status()).toBe(200);
    expect(await visibleTask.json()).toMatchObject({ source_id: null });
    expect((await delegate.get(`/api/v1/tasks/${otherTaskId}`)).status()).toBe(404);
    expect((await delegate.get(articleUrl)).status()).toBe(404);
    expect((await director.post(`${endpoint}/grants/${managementId}/revoke`)).status()).toBe(201);
    expect((await delegate.get(`/api/v1/tasks/${taskId}`)).status()).toBe(404);

    await test.step('US-004 чужие письма, файлы и поручения скрыты, уведомление следует за правом исполнителя', async () => {
      for (const [path, absent] of [[articleUrl, `${articles}/${randomUUID()}`],
        [`${articleUrl}/files/${shared.id}`, `${articles}/${randomUUID()}/files/${shared.id}`],
        [`/api/v1/tasks/${taskId}`, `/api/v1/tasks/${randomUUID()}`],
        [`/api/v1/tasks/${taskId}/materials`, `/api/v1/tasks/${randomUUID()}/materials`],
        [`/api/v1/tasks/${taskId}/materials/files/${shared.id}`, `/api/v1/tasks/${randomUUID()}/materials/files/${shared.id}`]]) {
        const [denied, unknown] = await Promise.all([tech.get(path), tech.get(absent)]);
        expect(denied.status()).toBe(404);
        expect(await denied.json()).toEqual(await unknown.json());
      }
      for (const path of [articles, '/api/v1/tasks', '/api/v1/notifications']) {
        const response = await tech.get(path);
        expect(response.status()).toBe(200);
        expect(await response.json()).toEqual([]);
      }
      expect((await tech.get('/api/v1/messages')).status()).toBe(404);
      expect((await tech.get('/api/v1/events', { timeout: 5000 })).status()).toBe(404);
      expect((await recipient.get(`/api/v1/tasks/${otherTaskId}`)).status()).toBe(404);
      const emptyMaterials = await recipient.get(`/api/v1/tasks/${taskId}/materials`);
      expect(emptyMaterials.status()).toBe(200);
      expect(await emptyMaterials.json()).toMatchObject({ files: [] });
      expect((await tech.post(`/api/v1/tasks/${taskId}/result`, { data: { result: 'Проверка T-012' } })).status()).toBe(404);
      expect((await recipient.post(`/api/v1/tasks/${otherTaskId}/result`, { data: { result: 'Проверка T-012' } })).status()).toBe(404);
      fixture(`
        await client.query('INSERT INTO notification (task_id, recipient_id) VALUES ($1, $2)', tasks[0].slice(0, 2));
      `);
      expect(await (await recipient.get('/api/v1/notifications')).json()).toEqual([
        { task_id: taskId, summary: 'T-012', created_at: expect.any(String) }
      ]);
      expect(await (await recipient.get('/api/v1/tasks?page=1&scope=mine&q=T-012')).json()).toMatchObject({
        items: [{ id: taskId }], hasMore: false
      });
      expect(await (await recipient.get('/api/v1/tasks?page=2&scope=mine&q=T-012')).json()).toEqual({ items: [], hasMore: false });
      fixture(`
        await client.query('UPDATE task SET assignee_id = $1 WHERE id = $2 AND assignee_id = $3',
          [users[0][0], tasks[0][0], tasks[0][1]]);
      `);
      expect(await (await recipient.get('/api/v1/notifications')).json()).toEqual([]);
      expect(await (await recipient.get('/api/v1/tasks?page=1&scope=mine&q=T-012')).json()).toEqual({ items: [], hasMore: false });
      expect(await (await recipient.get(`/api/v1/tasks/${taskId}`)).json()).toMatchObject({ source_id: null });
      expect((await recipient.get(articleUrl)).status()).toBe(404);
      expect((await recipient.post(`/api/v1/tasks/${taskId}/result`, { data: { result: 'Синтетический результат' } })).status()).toBe(404);
      expect((await delegate.get(articleUrl)).status()).toBe(200);
      expect((await delegate.post(`/api/v1/tasks/${taskId}/result`, { data: { result: 'Синтетический результат' } })).status()).toBe(201);
    });
  } finally {
    try {
      fixture(`
        const ids = users.map(user => user[0]);
        await client.query('DELETE FROM mail_reply WHERE actor_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM notification WHERE task_id = ANY($1::uuid[]) AND recipient_id = ANY($2::uuid[])', [tasks.map(task => task[0]), ids]);
        await client.query('DELETE FROM task WHERE id = ANY($1::uuid[]) AND assignee_id = ANY($2::uuid[])', [tasks.map(task => task[0]), ids]);
        await client.query('DELETE FROM app_session WHERE user_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM business_grant WHERE user_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM permission_delegation WHERE user_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM app_user WHERE id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM department WHERE id = ANY($1::uuid[])', [departments]);
      `);
    } finally {
      await Promise.all([director.dispose(), delegate.dispose(), recipient.dispose(), tech.dispose(), browserContext?.close(), delegateContext?.close()]);
    }
  }
});

test('US-003 директор открывает выдачу прав и делегирование на телефоне', async ({ page, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || site.port !== (process.env.PLATFORM_PORT ?? '15173') || !['localhost', '127.0.0.1'].includes(site.hostname),
    'Проверка использует синтетическую учётную запись директора.');
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByLabel('Тестовая почта').fill('director@example.test');
  await page.getByLabel('Пароль').fill(env.E00_PERSON_DIRECTOR_PASSWORD);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await page.getByRole('button', { name: 'Открыть меню' }).click();
  await page.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Сотрудники' }).click();
  await page.getByRole('list', { name: 'Справочник сотрудников' })
    .getByRole('button').filter({ hasText: 'person-b@example.test' }).click();
  await page.getByRole('button', { name: 'Права доступа', exact: true }).click();
  await page.getByRole('button', { name: 'Выдать право', exact: true }).click();
  await expect(page.getByLabel('Общий ящик')).toBeVisible();
  await page.getByRole('button', { name: 'Делегировать выдачу прав', exact: true }).click();
  await expect(page.getByLabel('Подразделение получателей')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Сохранить полномочие' })).toBeVisible();
  expect(await page.locator('body').evaluate(body => body.scrollWidth)).toBeLessThanOrEqual(390);
});

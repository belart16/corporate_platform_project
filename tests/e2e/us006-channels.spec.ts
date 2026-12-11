import { expect, test, type Browser, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { parseEnv } from 'node:util';

test.use({ actionTimeout: 10_000 });

const management = '/api/v1/channel-management';
const permissions = '/api/v1/permissions';
const env = () => parseEnv(readFileSync('.env.integration', 'utf8'));

async function login(browser: Browser, origin: string, localPart: string, fixture: string) {
  const context = await browser.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  const api = context.request;
  const data = { email: `${localPart}@example.test`, password: env()[`E00_PERSON_${fixture}_PASSWORD`] };
  let response = await api.post('/api/v1/auth/login', { data });
  if (response.status() === 429) {
    // The local suite shares one backend address and its one-minute login limit.
    await response.dispose();
    await setTimeout(60_000);
    response = await api.post('/api/v1/auth/login', { data });
  }
  expect(response.status()).toBe(201);
  return { context, api, id: (await response.json()).id as string };
}

async function replay(page: Page, after: number, sentinel: number) {
  return page.evaluate(async ({ after, sentinel }) => {
    const response = await fetch('/api/v1/events', {
      headers: { 'Last-Event-ID': String(after) }, signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok || !response.body) throw new Error('Поток событий недоступен');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (!text.includes(`id: ${sentinel}\nevent: message`)) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Контрольное событие не получено');
        text += decoder.decode(value, { stream: true });
      }
      return [...text.matchAll(/^id: (\d+)\nevent: message$/gm)].map(match => Number(match[1]));
    } finally { await reader.cancel(); }
  }, { after, sentinel });
}

test('US-006 управление закрытым каналом, темы и немедленный отзыв доступа', async ({ browser, baseURL }) => {
  const site = new URL(baseURL!);
  test.skip(site.protocol !== 'http:' || site.port !== (process.env.PLATFORM_PORT ?? '15173') ||
    !['localhost', '127.0.0.1'].includes(site.hostname), 'Требуется синтетический контур corp-e00.');
  const director = await login(browser, site.origin, 'director', 'DIRECTOR');
  const tech = await login(browser, site.origin, 'technician', 'TECH');
  const a = await login(browser, site.origin, 'person-a', 'A');
  const b = await login(browser, site.origin, 'person-b', 'B');
  const c = await login(browser, site.origin, 'person-c', 'C');
  const suffix = randomUUID().slice(0, 8);
  const name = 'T-003 US-006 ' + suffix;
  const topic = 'Поставка ' + suffix;
  const firstTopic = 'План ' + suffix;
  const message = 'Проверка канала ' + suffix;
  const hidden = 'Сообщение после исключения ' + suffix;
  let delegation: string | undefined;
  try {
    const departments = await Promise.all(['Отдел US-006 ', 'Чужой отдел US-006 '].map(async prefix => {
      const created = await tech.api.post('/api/v1/admin/departments', { data: { name: prefix + suffix } });
      expect(created.status()).toBe(201);
      return await created.json() as { id: string; name: string };
    }));
    const [department, other] = departments;
    const channelInput = { name, departmentId: department.id };
    const scope = { userId: a.id, departmentId: department.id, operation: 'department_channels' };
    expect((await tech.api.post('/api/v1/admin/employees', { data: { display_name: 'Тест служебного адреса',
      email: 'channel-steward@example.test', password: randomUUID(), department_id: department.id, role: 'employee' } })).status()).toBe(400);
    expect((await a.api.post(management, { data: channelInput })).status()).toBe(403);
    expect((await tech.api.post(management, { data: channelInput })).status()).toBe(403);
    expect((await a.api.post(permissions + '/delegations', { data: scope })).status()).toBe(403);

    const directorPage = await director.context.newPage();
    await directorPage.goto('/');
    await directorPage.getByRole('button', { name: 'Сотрудники', exact: true }).click();
    await directorPage.getByRole('list', {name:'Справочник сотрудников'}).getByRole('button', {name:/person-a@example\.test/}).click();
    await directorPage.getByRole('region', {name:'Карточка сотрудника'}).getByRole('button', {name:'Права доступа', exact:true}).click();
    await directorPage.getByRole('button', { name: 'Делегировать выдачу прав' }).click();
    await directorPage.getByLabel('Операция').selectOption('department_channels');
    await directorPage.getByLabel('Подразделение получателей').selectOption(department.id);
    const grant = directorPage.waitForResponse(item => item.url().endsWith(permissions + '/delegations') && item.request().method() === 'POST');
    await directorPage.getByRole('button', { name: 'Сохранить полномочие' }).click();
    const granted = await grant;
    expect(granted.status()).toBe(201);
    delegation = (await granted.json()).id;
    expect((await a.api.post(management, { data: { ...channelInput, departmentId: other.id } })).status()).toBe(403);

    const aPage = await a.context.newPage();
    const bPage = await b.context.newPage();
    const cPage = await c.context.newPage();
    await Promise.all([aPage.goto('/'), bPage.goto('/'), cPage.goto('/')]);
    await aPage.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await aPage.getByRole('button', { name: 'Создать канал', exact: true }).click();
    await aPage.getByLabel('Подразделение', { exact: true }).selectOption(department.id);
    await aPage.getByLabel('Название канала').fill(name);
    await aPage.getByLabel('Название первой темы').fill(firstTopic);
    const create = aPage.waitForResponse(item => item.url().endsWith(management) && item.request().method() === 'POST');
    await aPage.getByRole('button', { name: 'Далее', exact: true }).click();
    await aPage.getByRole('button', { name: 'Создать', exact: true }).click();
    const created = await create;
    expect(created.status()).toBe(201);
    const { id } = await created.json() as { id: number };
    const members = `${management}/${id}/members`;
    const channelPath = `/api/v1/channels/${id}`;
    const channelButton = (page: Page) => page.getByRole('complementary', {name:'Диалоги'}).getByRole('button', { name, exact: true });
    const selectChannel = (page: Page) => channelButton(page).click();
    const listed = async (api: typeof a.api) => (await (await api.get('/api/v1/channels')).json()).map((channel: { id: number }) => channel.id);
    expect(await (await a.api.get(members)).json()).toEqual([expect.objectContaining({ id: a.id })]);
    expect(await listed(a.api)).toContain(id);
    expect(await (await a.api.get(channelPath + '/topics')).json()).toContain(firstTopic);
    await expect(aPage.getByRole('region', {name:'Канал ' + name}).getByText(firstTopic, { exact: true })).toBeVisible();
    expect(await listed(b.api)).not.toContain(id);
    expect(await listed(director.api)).not.toContain(id);
    expect((await director.api.get(members)).status()).toBe(200);
    expect((await director.api.get(channelPath + '/topics')).status()).toBe(404);
    expect((await director.api.post(channelPath + '/topics', { data: { name: 'Нет доступа' } })).status()).toBe(404);
    expect((await c.api.get(members)).status()).toBe(404);
    expect((await a.api.post(members, { data: { userId: director.id, subscribed: true } })).status()).toBe(403);
    expect((await director.api.post(management, { data: channelInput })).status()).toBe(400);
    expect(await listed(director.api)).not.toContain(id);
    await channelButton(aPage).click({button: 'right'});
    await aPage.getByRole('menuitem', {name: 'Управление'}).click();
    await expect(aPage.getByRole('button', { name: 'Исключить Назначающий' })).toBeVisible();
    await aPage.getByLabel('Добавить сотрудника').selectOption(b.id);
    await aPage.getByRole('button', { name: 'Добавить участника' }).click();
    await expect(aPage.getByRole('button', { name: 'Исключить Исполнитель' })).toBeVisible();
    await aPage.getByRole('region', {name, exact: true}).getByRole('button', {name: 'Закрыть', exact: true}).click();
    expect(await listed(c.api)).not.toContain(id);
    await expect(channelButton(cPage)).toHaveCount(0);
    if (await channelButton(aPage).getAttribute('aria-expanded') !== 'true') await selectChannel(aPage);
    await selectChannel(bPage);
    const openTopic = channelButton(aPage).locator('xpath=ancestor::li[1]').getByRole('button', { name: 'Новая тема', exact: true });
    await openTopic.click();
    const topicEditor = aPage.getByRole('region', { name: 'Новая тема' });
    const topicName = topicEditor.getByLabel('Название темы');
    await topicName.fill(topic);
    await topicName.press('Escape');
    await expect(openTopic).toBeFocused();
    await openTopic.click();
    await expect(topicName).toHaveValue(topic);
    await topicEditor.getByRole('button', { name: 'Создать тему', exact: true }).click();
    await expect(topicEditor).toHaveCount(0);
    await aPage.getByLabel('Сообщение', { exact: true }).fill(message);
    await aPage.getByRole('button', { name: 'Отправить сообщение' }).click();
    await expect(aPage.getByText(message, { exact: true })).toBeVisible();
    const topicButton = bPage.getByRole('complementary', { name: 'Диалоги' }).getByRole('button', { name: topic, exact: true });
    await expect(channelButton(bPage)).toHaveAccessibleDescription('Непрочитанных: 1', { timeout: 15_000 });
    await expect(topicButton).toHaveAccessibleDescription('Непрочитанных: 1');
    const personalText = 'Данные к графику ' + randomUUID();
    expect((await a.api.post('/api/v1/messages', { data: { recipientId: b.id, content: personalText } })).status()).toBe(201);
    const personal = bPage.getByRole('button', { name: 'Личная беседа: Назначающий', exact: true });
    await expect(personal).toContainText(personalText);
    await personal.click();
    await expect(bPage.getByText(personalText, { exact: true })).toBeVisible();
    const draft = bPage.getByRole('textbox', { name: 'Сообщение', exact: true });
    await draft.fill('Черновик для личной беседы');
    const filters = bPage.getByRole('group', { name: 'Тип чата' });
    await filters.getByRole('button', { name: 'Каналы', exact: true }).click();
    await expect(personal).toHaveCount(0);
    await selectChannel(bPage);
    await expect(topicButton).toBeHidden();
    await selectChannel(bPage);
    await expect(topicButton).toBeVisible();
    await expect(bPage.getByText(personalText, { exact: true })).toBeVisible();
    await expect(draft).toHaveValue('Черновик для личной беседы');
    const topicHeight = (await topicButton.boundingBox())!.height;
    await bPage.bringToFront();
    const topicRead = bPage.waitForResponse(response => response.url().endsWith('/api/v1/chat/read') &&
      response.request().method() === 'POST');
    await topicButton.click();
    await expect(bPage.getByText(message, { exact: true })).toBeVisible();
    expect((await topicRead).ok()).toBe(true);
    await expect(topicButton).toHaveAccessibleDescription('', { timeout: 15_000 });
    expect((await topicButton.boundingBox())!.height).toBe(topicHeight);
    await bPage.setViewportSize({ width: 390, height: 844 });
    const back = bPage.getByRole('button', { name: 'Назад к списку чатов', exact: true });
    await back.click();
    await topicButton.click();
    await expect(bPage.getByText(message, { exact: true })).toBeVisible();
    await bPage.setViewportSize({ width: 1440, height: 900 });
    await filters.getByRole('button', { name: 'Все', exact: true }).click();
    await personal.click();
    await expect(draft).toHaveValue('Черновик для личной беседы');
    await topicButton.click();
    await selectChannel(bPage);
    await expect(topicButton).toBeHidden();
    await expect(bPage.getByText(message, { exact: true })).toBeVisible();
    await bPage.reload();
    await expect(bPage.getByText(message, { exact: true })).toBeVisible();
    await expect(topicButton).toHaveAttribute('aria-current', 'page');
    await channelButton(bPage).click({button: 'right'});
    await bPage.getByRole('menuitem', {name: 'Закрепить', exact: true}).click();
    await bPage.getByLabel('Сообщение', { exact: true }).fill('Ответ в теме ' + suffix);
    await bPage.getByRole('button', { name: 'Отправить сообщение' }).click();
    await expect(aPage.getByText('Ответ в теме ' + suffix, { exact: true })).toBeVisible();
    const unrelated = 'Другая тема ' + suffix;
    expect((await a.api.post(channelPath + '/topics', { data: { name: unrelated } })).status()).toBe(201);
    expect((await a.api.post('/api/v1/messages', { data: { channelId: id, topic: unrelated, content: unrelated } })).status()).toBe(201);
    await expect(bPage.getByRole('button', { name: unrelated, exact: true })).toHaveCount(1);
    await expect(bPage.getByRole('list', { name: 'Сообщения' }).getByText(unrelated, { exact: true })).toHaveCount(0);
    const topicHistory = await b.api.get(channelPath + '/messages?' + new URLSearchParams({ topic }));
    expect(topicHistory.ok(), topicHistory.ok() ? undefined : await topicHistory.text()).toBe(true);
    expect((await topicHistory.json())
      .map((item: { content: string }) => item.content)).toEqual([message, 'Ответ в теме ' + suffix]);

    const data = { channelId: id, topic, content: `Материалы ${suffix}`, filenames: ['us007-channel.txt', 'us007-channel.md'] };
    const fileTexts = ['Synthetic channel attachment', '# Synthetic Markdown attachment'];
    const batch = (name = topic) => {
      const multipart = new FormData();
      multipart.set('payload', JSON.stringify({ ...data, topic: name }));
      for (const text of fileTexts) multipart.append('file', new Blob([text]), 'upload');
      return multipart;
    };
    const headers = { 'Idempotency-Key': randomUUID() };
    const upload = '/api/v1/messages/with-file';
    const sent = await a.api.post(upload, { headers, multipart: batch() });
    expect(sent.status()).toBe(201);
    const { id: fileMessage } = await sent.json();
    expect(await (await a.api.post(upload, { headers, multipart: batch() })).json()).toEqual({ id: fileMessage });
    expect((await a.api.post(upload, { headers, multipart: batch(unrelated) })).status()).toBe(409);
    const detail = `/api/v1/messages/${fileMessage}`;
    const fileLinks = fileTexts.map((_, index) => `${detail}/files/${index + 1}`);
    for (const [index, path] of fileLinks.entries()) {
      expect(await (await b.api.get(path)).text()).toBe(fileTexts[index]);
      expect((await c.api.get(path)).status()).toBe(404);
      await expect(bPage.locator(`a[href="${path}"]`)).toContainText(data.filenames[index]);
    }
    expect((await b.api.post(detail + '/activity', { data: { selection: 'starred', selected: true } })).status()).toBe(201);

    const search = bPage.getByRole('searchbox', { name: 'Поиск по сообщениям' });
    await bPage.getByRole('button', { name: 'Поиск по сообщениям', exact: true }).click();
    await search.fill(data.content);
    await bPage.getByRole('button', { name: 'Найти', exact: true }).click();
    const found = bPage.getByRole('region', { name: 'Результаты поиска' }).getByText(data.content, { exact: true });
    await expect(found).toBeVisible();
    await expect.poll(async () => (await (await b.api.get(detail)).json()).unread).toBe(false);

    const subscriptions = await (await director.api.get('/api/v1/channels')).json() as { name: string; kind?: string }[];
    const subscribedChannel = subscriptions.find(item => item.kind !== 'group');
    expect(subscribedChannel).toBeDefined();
    const { promise: catalogGate, resolve: releaseCatalog } = Promise.withResolvers<void>();
    await directorPage.route('**/api/v1/channels', async route => {
      await catalogGate;
      await route.continue();
    }, { times: 1 });
    const membership = directorPage.getByText('Для переписки требуется членство.', {exact: true});
    try {
      await directorPage.getByRole('button', { name: 'Чаты', exact: true }).click();
      await channelButton(directorPage).click();
      await expect(membership).toBeVisible();
    } finally { releaseCatalog(); }
    await expect(directorPage.getByRole('button', { name: subscribedChannel!.name, exact: true })).toHaveAttribute('aria-expanded', 'false');
    await expect(membership).toBeVisible();
    await directorPage.getByRole('region', {name: 'Канал ' + name}).getByRole('button', {name, exact: true}).click();
    const exclude = directorPage.getByRole('button', { name: 'Исключить Исполнитель' });
    await expect(exclude).toBeVisible();
    await exclude.click();
    await expect(exclude).toHaveCount(0);
    expect(await listed(director.api)).not.toContain(id);
    expect((await director.api.get(detail)).status()).toBe(404);
    await expect(found).toHaveCount(0);
    await bPage.getByRole('button', { name: /Вернуться в чат|Закрыть поиск/ }).click();
    await expect(channelButton(bPage)).toHaveCount(0);
    await expect(bPage.getByText(message, { exact: true })).toHaveCount(0);
    expect(await listed(b.api)).not.toContain(id);
    for (const observer of [b, c]) {
      for (const path of [channelPath + '/topics', channelPath + '/messages', detail, ...fileLinks]) {
        expect((await observer.api.get(path)).status()).toBe(404);
      }
      expect((await observer.api.post(detail + '/activity', { data: { selection: '1f44d', selected: true } })).status()).toBe(404);
      expect(await (await observer.api.get('/api/v1/chat/message-activity?ids=' + fileMessage)).json()).toEqual([]);
      const saved = await observer.api.get('/api/v1/messages?' + new URLSearchParams({ starred: 'true', q: data.content }));
      expect(await saved.json()).toEqual([]);
      expect((await observer.api.post('/api/v1/messages', { data: { channelId: id, topic, content: 'Проверка отказа' } })).status()).toBe(404);
      expect((await observer.api.post(upload, { headers, multipart: batch() })).status()).toBe(404);
      expect(await (await observer.api.get('/api/v1/messages?q=' + suffix)).json()).toEqual([]);
      expect(await (await observer.api.get('/api/v1/messages?unread=true')).json())
        .not.toContainEqual(expect.objectContaining({ id: fileMessage }));
      expect((await observer.api.post(detail + '/read')).status()).toBe(404);
      expect((await observer.api.post('/api/v1/chat/read', { data: { ids: [fileMessage] } })).status()).toBe(404);
      const { channels } = await (await observer.api.get('/api/v1/chat/unread')).json();
      expect(channels).not.toContainEqual(expect.objectContaining({ id }));
    }
    const later = await a.api.post('/api/v1/messages', { data: { channelId: id, topic, content: hidden } });
    expect(later.status()).toBe(201);
    const { id: laterId } = await later.json();
    const direct = await a.api.post('/api/v1/messages', { data: { recipientId: b.id, content: 'Контроль SSE ' + suffix } });
    expect(direct.status()).toBe(201);
    const { id: sentinel } = await direct.json();
    const events = await replay(bPage, fileMessage - 1, sentinel);
    expect(events).toContain(sentinel);
    expect(events).not.toContain(fileMessage);
    expect(events).not.toContain(laterId);
    await expect(bPage.getByText(hidden, { exact: true })).toHaveCount(0);

    expect((await director.api.post(`${permissions}/delegations/${delegation}/revoke`)).status()).toBe(201);
    delegation = undefined;
    expect((await a.api.post(members, { data: { userId: b.id, subscribed: true } })).status()).toBe(404);
    expect((await a.api.get(channelPath + '/topics')).status()).toBe(200);
    expect((await director.api.get(members)).status()).toBe(200);
    expect((await director.api.get(channelPath + '/topics')).status()).toBe(404);
  } finally {
    if (delegation) await director.api.post(`${permissions}/delegations/${delegation}/revoke`);
    await Promise.all([director, tech, a, b, c].map(user => user.context.close()));
  }
});

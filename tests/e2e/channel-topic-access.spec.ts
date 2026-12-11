import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

test('US-006 отдельное членство в теме, приглашение и отзыв наследуемого участия', async ({ browser, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  test.skip(!['localhost', '127.0.0.1'].includes(new URL(origin).hostname), 'Требуется синтетический контур.');
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const accounts = [['director', 'DIRECTOR'], ['person-b', 'B'], ['person-c', 'C'], ['technician', 'TECH']];
  const contexts = await Promise.all(accounts.map(() => browser.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } })));
  const [director, participant, outsider, tech] = contexts.map(context => context.request);
  const request = '/api/v1';
  try {
    const [, participantId] = await Promise.all(accounts.map(async ([name, key], index) => {
      const login = await contexts[index].request.post(request + '/auth/login', { data: { email: `${name}@example.test`,
        password: env[`E00_PERSON_${key}_PASSWORD`] } });
      expect(login.status()).toBe(201);
      return (await login.json()).id as string;
    }));
    const suffix = randomUUID().slice(0, 8);
    const name = 'Закупки ' + suffix;
    const firstTopic = name + ' договоры';
    const secondTopic = 'Сметы ' + suffix;
    const department = await tech.post(request + '/admin/departments', { data: { name } });
    expect(department.status()).toBe(201);
    const room = await director.post(request + '/channel-management', { data: {
      name, firstTopic, topicAccess: 'independent', departmentId: (await department.json()).id, historyForNewMembers: true
    } });
    expect(room.status(), await room.text()).toBe(201);
    const { id: parent, topicId: first } = await room.json();
    const path = `/api/v1/channels/${parent}`;
    const created = await director.post(path + '/topics', { data: { name: secondTopic } });
    expect(created.status()).toBe(201);
    const { id: second } = await created.json();
    const send = async (id: number, content: string) => {
      const response = await director.post(request + '/messages', { data: { channelId: id, topic: '', content } });
      expect(response.status()).toBe(201);
      return (await response.json()).id;
    };
    const visibleId = await send(first, 'Согласование договора ' + suffix);
    const privateText = 'Резерв сметы ' + suffix;
    const multipart = new FormData();
    multipart.set('payload', JSON.stringify({ channelId: second, topic: '', content: privateText, filenames: ['budget.txt'] }));
    multipart.append('file', new Blob(['Synthetic budget attachment']), 'upload');
    const protectedFile = await director.post(request + '/messages/with-file', {
      headers: { 'Idempotency-Key': randomUUID() }, multipart
    });
    expect(protectedFile.status()).toBe(201);
    const { id: secret } = await protectedFile.json();
    const proprietor = await contexts[0].newPage();
    await proprietor.goto('/');
    const ownerList = proprietor.getByRole('list', { name: 'Беседы и каналы', exact: true });
    const ownerRow = ownerList.getByRole('button', { name, exact: true });
    await expect(ownerList.getByRole('listitem').first()).toContainText(name);
    const chatSearch = proprietor.getByRole('searchbox', { name: 'Поиск чатов', exact: true });
    const categories = proprietor.getByRole('group', { name: 'Тип чата' });
    const topics = ownerRow.locator('xpath=ancestor::li[1]').locator('.chat-topics');
    const secondRow = topics.getByRole('button', { name: secondTopic, exact: true });
    await expect(ownerRow).toHaveAttribute('aria-expanded', 'false');
    await chatSearch.fill(name.toUpperCase());
    await expect(ownerRow).toHaveAttribute('aria-expanded', 'true');
    await expect(topics.getByRole('button', { name: firstTopic, exact: true })).toBeVisible();
    await expect(secondRow).toHaveCount(0);
    await chatSearch.fill(secondTopic.toLowerCase());
    await expect(secondRow).toBeVisible();
    await categories.getByRole('button', { name: 'Группы', exact: true }).click();
    await expect(ownerRow).toHaveCount(0);
    await categories.getByRole('button', { name: 'Каналы', exact: true }).click();
    await expect(secondRow).toBeVisible();
    await chatSearch.clear();
    await expect(ownerRow).toHaveAttribute('aria-expanded', 'false');
    await ownerRow.click();
    await secondRow.click();
    await proprietor.getByRole('button', { name: 'Действия чата', exact: true }).click();
    await proprietor.getByRole('menuitem', { name: 'Закрепить', exact: true }).click();
    await expect(topics.getByRole('button').first()).toHaveAccessibleName(secondTopic);
    await proprietor.reload();
    await expect(topics.getByRole('button').first()).toHaveAccessibleName(secondTopic);
    await secondRow.click({ button: 'right' });
    await proprietor.getByRole('menuitem', { name: 'Открепить', exact: true }).click();
    await expect(topics.getByRole('button').first()).toHaveAccessibleName(firstTopic);
    await proprietor.getByRole('button', { name: 'Поиск по сообщениям', exact: true }).click();
    await proprietor.getByRole('searchbox', { name: 'Поиск по сообщениям', exact: true }).fill(suffix);
    await proprietor.getByRole('button', { name: 'Найти', exact: true }).click();
    const results = proprietor.getByRole('region', { name: 'Результаты поиска', exact: true });
    await expect(results.getByText(privateText, { exact: true })).toBeVisible();
    await expect(results.getByText('Согласование договора ' + suffix, { exact: true })).toHaveCount(0);
    await proprietor.close();
    const subscriptions = (id: number, subscribed: boolean) => director.post(`${request}/channel-management/${id}/members`,
      { data: { userId: participantId, subscribed } });
    expect((await subscriptions(first, true)).status()).toBe(201);
    expect((await subscriptions(first, true)).status()).toBe(201);
    expect(await (await participant.get(path + '/topics')).json()).toEqual([firstTopic]);
    expect((await participant.get(`${request}/messages/${visibleId}`)).status()).toBe(200);
    expect((await participant.get(`${request}/messages/${secret}`)).status()).toBe(404);
    expect((await participant.get(`${request}/messages/${secret}/files/1`)).status()).toBe(404);
    expect(await (await participant.get(`${request}/messages?${new URLSearchParams({ q: privateText })}`)).json()).toEqual([]);
    expect((await outsider.get(path + '/topics')).status()).toBe(404);
    expect((await outsider.get(`${request}/channels/${first}/notices`)).status()).toBe(404);
    const notices = await (await participant.get(`${request}/channels/${first}/notices`)).json() as { text: string }[];
    expect(notices.filter(notice => notice.text.includes('добавил(а)'))).toEqual([
      expect.objectContaining({ text: 'Директор добавил(а) Исполнитель' })
    ]);

    const page = await contexts[1].newPage();
    await page.goto('/');
    const list = page.getByRole('list', { name: 'Беседы и каналы', exact: true });
    const channel = list.getByRole('button', { name, exact: true });
    await expect(list.getByRole('listitem').first()).toContainText(name);
    const participantSearch = page.getByRole('searchbox', { name: 'Поиск чатов', exact: true });
    await participantSearch.fill(secondTopic);
    await expect(channel).toHaveCount(0);
    await participantSearch.fill(firstTopic);
    await expect(channel).toHaveAttribute('aria-expanded', 'true');
    await expect(list.getByRole('button', { name: secondTopic, exact: true })).toHaveCount(0);
    await list.getByRole('button', { name: firstTopic, exact: true }).click();
    await expect(page.getByText('Директор добавил(а) Исполнитель', { exact: true }).last()).toBeVisible();
    const update = `${request}/channel-management/${first}/update`;
    expect((await participant.post(update, { data: { name: 'Чужое имя' } })).status()).toBe(404);
    expect((await director.post(update, { data: { avatar: 'blue' } })).status()).toBe(400);
    const newName = 'Поставщики';
    expect((await director.post(update, { data: { name: newName } })).status()).toBe(201);
    expect((await subscriptions(parent, true)).status()).toBe(201);
    expect(await (await participant.get(path + '/topics')).json()).toEqual([newName, secondTopic]);
    expect(await (await participant.get(`${request}/messages/${secret}/files/1`)).text()).toBe('Synthetic budget attachment');
    expect((await subscriptions(parent, false)).status()).toBe(201);
    expect(await (await participant.get(path + '/topics')).json()).toEqual([newName]);
    expect((await participant.get(`${request}/messages/${visibleId}`)).status()).toBe(200);
    expect((await participant.get(`${request}/messages/${secret}/files/1`)).status()).toBe(404);
    expect((await subscriptions(first, false)).status()).toBe(201);
    expect((await participant.get(path + '/topics')).status()).toBe(404);
    expect((await participant.get(`${request}/messages/${visibleId}`)).status()).toBe(404);
    await expect(channel).toHaveCount(0);

    const legacyName = `Архив ${suffix}`;
    const legacyTopic = `Отчёт конструкторов ${suffix}`;
    const legacy = await director.post(request + '/channel-management', { data: {
      name: legacyName, firstTopic: legacyTopic, departmentId: (await department.json()).id
    } });
    expect(legacy.status()).toBe(201);
    expect((await participant.get(`${request}/channels/${(await legacy.json()).id}/topics`)).status()).toBe(404);
    await participantSearch.fill(legacyTopic);
    await expect(list.getByRole('button', { name: legacyName, exact: true })).toHaveCount(0);
    const archive = await contexts[0].newPage();
    await archive.goto('/');
    const archiveList = archive.getByRole('list', { name: 'Беседы и каналы', exact: true });
    const legacyRow = archiveList.getByRole('button', { name: legacyName, exact: true });
    await expect(legacyRow).toHaveAttribute('aria-expanded', 'false');
    await archive.getByRole('searchbox', { name: 'Поиск чатов', exact: true }).fill(`отчет конструкторов ${suffix}`);
    await expect(legacyRow).toHaveAttribute('aria-expanded', 'true');
    await archiveList.getByRole('button', { name: legacyTopic, exact: true }).click();
    await expect(archive.getByRole('region', { name: `Канал ${legacyName}`, exact: true }).getByText(legacyTopic, { exact: true })).toBeVisible();
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

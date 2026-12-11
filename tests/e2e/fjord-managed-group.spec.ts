import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

test('EN-008 именованная группа, аватар и два режима доступа к истории', async ({ browser, baseURL }) => {
  const origin = new URL(baseURL!);
  test.skip(origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname));
  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const accounts = [['person-a', 'A'], ['person-b', 'B'], ['person-c', 'C'], ['director', 'DIRECTOR']];
  const contexts = await Promise.all(accounts.map(() => browser.newContext({baseURL: origin.origin, extraHTTPHeaders: {Origin: origin.origin}})));
  try {
    const ids = await Promise.all(contexts.map(async (context, index) => {
      const [email, key] = accounts[index];
      const data = {email: email + '@example.test', password: env[`E00_PERSON_${key}_PASSWORD`]};
      let login = await context.request.post('/api/v1/auth/login', {data});
      if (login.status() === 429) {
        await login.dispose();
        await delay(60_000);
        login = await context.request.post('/api/v1/auth/login', {data});
      }
      expect(login.status()).toBe(201);
      return (await login.json()).id as string;
    }));
    const [a, b, c, director] = contexts.map(context => context.request);
    const page = await contexts[0].newPage();
    await page.goto('/');
    const token = randomUUID().slice(0, 8);
    const name = 'Группа планирования ' + token;
    await page.getByRole('button', {name:'Новый чат', exact:true}).click();
    await page.getByRole('button', {name:'Создать группу', exact:true}).click();
    await page.getByLabel('Название группы').fill(name);
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      const drawing = canvas.getContext('2d')!;
      drawing.fillStyle = '#527699';
      drawing.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await page.getByLabel('Аватар', {exact:true}).setInputFiles({name:'logo.png', mimeType:'image/png', buffer:Buffer.from(png, 'base64')});
    await expect(page.getByRole('dialog').locator('.chat-room-image')).toBeVisible();
    await page.getByRole('button', {name:'Далее', exact:true}).click();
    await page.getByRole('checkbox', {name:'Исполнитель', exact:true}).check({timeout:10_000});
    const created = page.waitForResponse(item => item.url().endsWith('/channel-management/groups') && item.request().method() === 'POST');
    await page.getByRole('button', {name:'Создать', exact:true}).click();
    const response = await created;
    expect(response.status(), response.ok() ? undefined : await response.text()).toBe(201);
    const {id} = await response.json();
    const settings = `/api/v1/channel-management/${id}`;
    const channel = `/api/v1/channels/${id}`;
    const room = page.getByRole('region', {name:'Группа ' + name});
    await expect(room).toBeVisible();
    await expect(room.getByText(`Назначающий создал(а) группу «${name}»`, {exact: true})).toBeVisible();
    await expect(page.getByRole('list', {name:'Беседы и каналы', exact:true}).getByRole('listitem').first()).toContainText(name);
    await expect(page.getByRole('complementary', {name:'Диалоги'}).getByRole('button', {name, exact:true})).not.toHaveAttribute('aria-expanded');
    expect((await (await a.get(settings + '/members')).json()).map((person: {id:string}) => person.id)).toEqual(expect.arrayContaining(ids.slice(0, 2)));
    const multipart = new FormData();
    multipart.set('payload', JSON.stringify({channelId:id, topic:'', content:'Защищённая запись ' + token, filenames:['план.txt']}));
    multipart.append('file', new Blob(['Synthetic group attachment']), 'upload');
    const sent = await a.post('/api/v1/messages/with-file', {headers:{'Idempotency-Key':randomUUID()}, multipart});
    expect(sent.status(), sent.ok() ? undefined : await sent.text()).toBe(201);
    const message = '/api/v1/messages/' + (await sent.json()).id;
    expect((await b.get(message)).status()).toBe(200);
    expect((await c.get(message)).status()).toBe(404);
    expect((await director.get(settings + '/members')).status()).toBe(200);
    expect((await director.get(channel + '/messages')).status()).toBe(404);
    expect((await director.get(message + '/files/1')).status()).toBe(404);
    expect((await b.post(settings + '/update', {data:{name:'Без полномочий'}})).status()).toBe(404);
    async function membership(subscribed: boolean) {
      expect((await a.post(settings + '/members', {data:{userId:ids[2], subscribed}})).status()).toBe(201);
    }
    await membership(true);
    await expect.poll(async () => (await (await c.get(channel + '/notices')).json()).map((item: {text: string}) => item.text))
      .toContain('Назначающий добавил(а) Наблюдатель');
    const invited = await contexts[2].newPage();
    await invited.goto('/');
    const chats = invited.getByRole('list', {name:'Беседы и каналы', exact:true});
    await expect(chats.getByRole('listitem').first()).toContainText(name);
    await chats.getByRole('button', {name, exact:true}).click();
    await expect(invited.getByRole('region', {name:'Группа ' + name}).getByText('Назначающий добавил(а) Наблюдатель', {exact:true})).toBeVisible();
    await invited.close();
    expect((await c.get(message)).status()).toBe(404);
    expect((await c.get(message + '/files/1')).status()).toBe(404);
    await membership(false);
    const openDetails = room.getByRole('button', {name, exact:true});
    const composer = room.getByRole('textbox', {name:'Сообщение', exact:true});
    await composer.fill('Черновик во время просмотра сведений');
    await openDetails.click();
    const details = page.getByRole('region', {name, exact:true});
    const roomName = details.getByLabel('Название', {exact:true});
    await expect(composer).toBeVisible();
    await roomName.fill(name + ' правка');
    await roomName.press('Escape');
    await expect(details.getByText('Есть несохранённые изменения.')).toBeVisible();
    await expect(roomName).toHaveValue(name + ' правка');
    await details.getByRole('button', {name:'Отбросить и закрыть'}).click();
    await expect(openDetails).toBeFocused();
    await expect(composer).toHaveValue('Черновик во время просмотра сведений');
    await openDetails.click();
    await expect(roomName).toHaveValue(name);
    await roomName.fill(name + ' план');
    await details.getByLabel('Показывать новым участникам прежние сообщения').check();
    await details.getByRole('button', {name:'Сохранить', exact:true}).click();
    await expect(page.getByRole('region', {name:'Группа ' + name + ' план'})).toBeVisible();
    await membership(true);
    expect((await c.get(message)).status()).toBe(200);
    expect(await (await c.get(message + '/files/1')).text()).toBe('Synthetic group attachment');
    const observer = await contexts[2].newPage();
    await observer.goto('/');
    await observer.getByRole('complementary', {name:'Диалоги'}).getByRole('button', {name:name + ' план', exact:true}).click();
    await observer.getByRole('button', {name:'Действия чата', exact:true}).click();
    await observer.getByRole('menuitem', {name:'Покинуть группу'}).click();
    await observer.getByRole('button', {name:'Покинуть', exact:true}).click();
    await expect(observer.getByRole('button', {name:name + ' план', exact:true})).toHaveCount(0);
    expect((await c.get(message + '/files/1')).status()).toBe(404);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

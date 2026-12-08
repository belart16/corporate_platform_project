import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const before = 'http://127.0.0.1:15185';
const after = 'http://127.0.0.1:15186';
const mock = pathToFileURL(process.argv[3] ?? 'C:/Users/Компьютер/Документы/Harness Lab/concepts/new_GPT/index.html');
const output = 'test-results/fjord-v2';
const sizes = [[1440, 900], [1920, 1080], [390, 844]];
const pictures = {
  compact: 'Компактное меню', overlay: 'Раскрытие меню поверх экрана', profile: 'Меню профиля',
  direct: 'Личная переписка, пустое поле', compose: 'Поле выросло до шести строк', group: 'Групповая переписка',
  channel: 'Канал с темами', mail: 'Открытое письмо', task: 'Карточка поручения',
  settings: 'Управление учётными записями', rights: 'Права директора'
};
const role = (page, type, name) => page.getByRole(type, { name, exact: true });
const button = (page, name) => role(page, 'button', name);
const note = 'Сверьте график поставки с планом на декабрь.';
const longTopic = 'Декабрьский график отгрузки комплектующих для производственного участка';
const paragraph = 'Подтверждена поставка со склада. В проекте графика указаны ответственные: проверьте готовность комплектующих и внесите изменения до конца дня.';

async function login(browser, account, fixture) {
  const context = await browser.newContext({ deviceScaleFactor: 1 });
  const password = process.env[`E00_PERSON_${fixture}_PASSWORD`];
  assert.ok(password, `Не задан тестовый пароль ${fixture}`);
  await api(context, '/auth/login', { email: `${account}@example.test`, password });
  return context;
}

async function api(context, endpoint, data) {
  const response = await context.request.fetch(before + '/api/v1' + endpoint, data ? {
    method: 'POST', headers: { Origin: before, 'Idempotency-Key': randomUUID() }, data
  } : undefined);
  assert.ok(response.ok(), `${endpoint}: HTTP ${response.status()}`);
  return response.json();
}

async function fixtures(context) {
  try { return JSON.parse(await readFile(`${output}/fixtures.json`, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const people = await api(context, '/people');
  const assignee = people.find(person => person.display_name === 'Исполнитель');
  const observer = people.find(person => person.display_name === 'Наблюдатель');
  assert.ok(assignee?.chat_ready && observer?.chat_ready, 'Нужны синтетические сотрудники B и C');
  const direct = await api(context, '/messages', { recipientIds: [assignee.id], content: note });
  const group = await api(context, '/messages', { recipientIds: [assignee.id, observer.id], content: paragraph });
  const channels = await api(context, '/channels');
  const channel = channels.find(item => /^Материалы [EЕ][0О]{2}$/iu.test(item.name)) ?? channels.find(item => item.private);
  assert.ok(channel, 'Нужен доступный закрытый синтетический канал');
  await api(context, '/messages', { channelId: channel.id, topic: 'План работ', content: note });
  const topic = longTopic.slice(0, 60).replace(/\s+\S*$/, '');
  await api(context, '/messages', { channelId: channel.id, topic, content: paragraph });
  const letters = await api(context, '/mail/articles');
  const letter = letters.find(item => item.subject.includes('длинное синтетическое письмо')) ??
    letters.find(item => item.subject === 'E00 info — синтетическое письмо');
  const tasks = await api(context, '/tasks');
  const task = tasks.find(item => item.instruction === 'Проверить синтетический расчёт') ?? tasks[0];
  assert.ok(letter && task, 'Нужны синтетическое письмо и поручение из контура Е00');
  const info = { direct: (await api(context, `/messages/${direct.id}`)).conversation.other_participants.join(', '),
    group: (await api(context, `/messages/${group.id}`)).conversation.other_participants.join(', '), channel, topic, letter, task };
  await writeFile(`${output}/fixtures.json`, JSON.stringify(info, null, 2));
  return info;
}

async function shot(page, side, size, name) {
  const dir = `${output}/${side}/${size.join('x')}`;
  await mkdir(dir, { recursive: true });
  await page.screenshot({path: `${dir}/${name}.png`, animations: 'disabled', caret: 'hide'});
}

async function moduleButton(page, name, mobile) {
  if (mobile) await button(page, 'Открыть меню').click();
  await button(role(page, 'navigation', 'Разделы'), name).click();
  await page.mouse.move(800, 22);
}

async function capture(contexts, info, side, size) {
  const origin = side === 'before' ? before : after;
  const [width, height] = size;
  const mobile = width === 390;
  const page = await contexts.employee.newPage();
  await page.setViewportSize({width, height});
  await page.goto(origin);
  const dialogs = role(page, 'complementary', 'Диалоги');
  await dialogs.waitFor();
  if (side === 'before' && !mobile) await button(page, 'Свернуть меню').click();
  await page.mouse.move(width - 10, 15);
  await shot(page, side, size, 'compact');
  if (mobile) {
    await button(page, 'Открыть меню').click();
    await shot(page, side, size, 'overlay');
    await page.keyboard.press('Escape');
  } else {
    await page.locator('.sidebar').hover({position: {x: 30, y: 30}});
    await page.waitForTimeout(210);
    await shot(page, side, size, 'overlay');
    await page.mouse.move(width - 10, 10);
  }
  if (side === 'after') {
    await button(page, 'Меню профиля').click();
    await button(page, 'Мой профиль').waitFor();
    await shot(page, side, size, 'profile');
    await page.keyboard.press('Escape');
  } else {
    await button(page, 'Профиль').click();
    await shot(page, side, size, 'profile');
    await moduleButton(page, 'Чаты', mobile);
  }
  if (mobile && !await dialogs.isVisible()) await button(page, 'Назад к списку чатов').click();
  await button(dialogs, 'Личная беседа: ' + info.direct).click();
  const history = role(page, 'region', 'История сообщений');
  const composer = role(page, 'textbox', 'Сообщение');
  await history.getByText(note, {exact: true}).last().waitFor();
  await shot(page, side, size, 'direct');
  await composer.fill(Array.from({ length: 10 }, (_, index) => `${index + 1}. ${paragraph}`).join('\n'));
  if (side === 'after') {
    const height = await composer.evaluate(element => ({ height: element.clientHeight, scroll: element.scrollHeight,
      line: parseFloat(getComputedStyle(element).lineHeight), bar: getComputedStyle(element).scrollbarWidth }));
    assert.ok(height.height >= height.line * 6 && height.height < height.line * 7 && height.scroll > height.height && height.bar === 'none',
      `Поле ввода должно прокручиваться после шести строк: ${JSON.stringify(height)}`);
  }
  await shot(page, side, size, 'compose');
  if (mobile) await button(page, 'Назад к списку чатов').click();
  await button(dialogs, 'Группа: ' + info.group).click();
  await history.getByText(paragraph, {exact: true}).last().waitFor();
  await shot(page, side, size, 'group');
  if (mobile) await button(page, 'Назад к списку чатов').click();
  const channelRow = button(dialogs, info.channel.name);
  if (await channelRow.getAttribute('aria-expanded') !== 'true') await channelRow.click();
  await page.locator('.chat-topics').getByRole('button', {name: info.topic, exact: true}).click();
  await history.getByText(paragraph, {exact: true}).last().waitFor();
  await shot(page, side, size, 'channel');
  await page.goto(`${origin}/?article=${info.letter.id}`);
  await role(page, 'heading', info.letter.subject).waitFor();
  if (!mobile) await page.locator('.fjord-mail-row[aria-current="true"]').waitFor();
  await shot(page, side, size, 'mail');
  await page.goto(`${origin}/?task=${info.task.id}`);
  await role(page, 'heading', info.task.instruction).waitFor();
  await shot(page, side, size, 'task');
  await page.close();

  const technician = await contexts.technician.newPage();
  await technician.setViewportSize({width, height});
  await technician.goto(origin);
  if (side === 'after') {
    await button(technician, 'Меню профиля').click();
    await button(technician, 'Настройки').click();
    await button(technician, 'Учётные записи').click();
  } else await moduleButton(technician, 'Сотрудники', mobile);
  await technician.locator('.entry').first().waitFor();
  await shot(technician, side, size, 'settings');
  await technician.close();

  const director = await contexts.director.newPage();
  await director.setViewportSize({width, height});
  await director.goto(origin);
  await moduleButton(director, 'Сотрудники', mobile);
  await director.getByRole('combobox', {name:'Сотрудник', exact:true}).waitFor();
  await shot(director, side, size, 'rights');
  await director.close();
}

async function reference(browser, size) {
  const [width, height] = size;
  const page = await browser.newPage({ viewport: {width, height}, deviceScaleFactor: 1 });
  const go = async view => {
    const url = new URL(mock);
    url.searchParams.set('view', view);
    await page.goto(url.href);
  };
  await go('chats');
  await page.locator('[data-action="openChat"]').first().click();
  await shot(page, 'reference', size, 'direct');
  await go('mail');
  await page.locator('[data-action="openMail"]').first().click();
  await shot(page, 'reference', size, 'mail');
  await go('tasks');
  await page.locator('[data-action="openTask"]').first().click();
  await shot(page, 'reference', size, 'task');
  await page.close();
}

async function gallery() {
  const content = [];
  for (const size of sizes) {
    content.push(`<h2>${size.join(' × ')}</h2>`);
    for (const [file, name] of Object.entries(pictures)) {
      const tiles = [];
      for (const [side, title] of [['reference', 'Макет'], ['before', 'До, 15185'], ['after', 'После, 15186']]) {
        const image = `${side}/${size.join('x')}/${file}.png`;
        let png;
        try { png = await readFile(`${output}/${image}`); }
        catch (error) { if (error.code === 'ENOENT' && side === 'reference') continue; throw error; }
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], size, image);
        tiles.push(`<figure><figcaption>${title}</figcaption><a href="${image}"><img loading="lazy" src="${image}" alt="${name}, ${title}"></a></figure>`);
      }
      content.push(`<h3>${name}</h3><section>${tiles.join('')}</section>`);
    }
  }
  await writeFile(`${output}/index.html`, `<!doctype html><html lang="ru"><meta charset="utf-8"><title>EN-008 «Фьорд»</title>
<style>body{margin:24px;font:16px/1.45 system-ui;color:#19263a;background:#edf2f7}section{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;flex:1 1 270px}img{border:1px solid #d5deeb;width:100%;height:auto}figcaption{margin-bottom:4px}</style>
<h1>EN-008 «Фьорд»</h1><p>Один браузер, масштаб 100%. Нажмите на снимок, чтобы открыть его в исходном размере.</p>
<p>В сборке до правок наведение не раскрывает меню, действие профиля открывает отдельный экран. На телефоне меню открыто нажатием.</p>
${content.join('\n')}</html>`);
}

const mode = process.argv[2];
assert.ok(['before', 'after', 'reference', 'gallery'].includes(mode), 'Укажите before, after, reference или gallery.');
await mkdir(output, { recursive: true });
if (mode === 'gallery') await gallery();
else {
  const browser = await chromium.launch({ channel: 'msedge' });
  try {
    if (mode === 'reference') for (const size of sizes) await reference(browser, size);
    else {
      const employee = await login(browser, 'person-a', 'A');
      const technician = await login(browser, 'technician', 'TECH');
      const director = await login(browser, 'director', 'DIRECTOR');
      const info = await fixtures(employee);
      if (mode === 'before') {
        const [history, people] = await Promise.all([api(employee, '/messages'), api(employee, '/people')]);
        for (const [members, content] of [[info.direct, note], [info.group, paragraph]]) {
          if (history.some(message => message.content === content && message.conversation?.other_participants.join(', ') === members)) continue;
          const ids = members.split(', ').map(name => people.find(person => person.display_name === name)?.id);
          assert.ok(ids.every(Boolean), 'Нужны участники синтетической беседы');
          await api(employee, '/messages', {recipientIds: ids, content});
        }
      }
      for (const size of sizes) await capture({employee, technician, director}, info, mode, size);
    }
  } finally { await browser.close(); }
}

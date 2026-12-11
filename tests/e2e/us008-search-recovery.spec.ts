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

test('US-008 поиск, непрочитанное и восстановление более 100 событий', async ({ browser, baseURL }) => {
  const origin = new URL(baseURL!);
  test.skip(origin.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(origin.hostname),
    'Требуется синтетический контур corp-e00.');
  test.setTimeout(180_000);
  const a = await login(browser, origin.origin, 'A');
  const b = await login(browser, origin.origin, 'B');
  const c = await login(browser, origin.origin, 'C');
  const secondSession = await login(browser, origin.origin, 'B');
  const token = 'us008' + randomUUID().replaceAll('-', '');
  const send = async (content: string, recipientId = b.id) => {
    const response = await a.api.post('/api/v1/messages', { data: { recipientId, content } });
    expect(response.status(), response.ok() ? undefined : await response.text()).toBe(201);
    return (await response.json()).id as number;
  };
  try {
    const page = await b.context.newPage();
    await page.goto('/health/live');
    const baseline = await send('Контрольная точка ' + token);
    const outside = await send('Чужая беседа ' + token, c.id);
    const missed: number[] = [];
    for (let first = 0; first < 105; first += 5) {
      // Exercise replay depth within Zulip's normal API budget.
      if (first) await setTimeout(1_600);
      const batch = await Promise.all(Array.from({ length: 5 }, (_, index) => send(`${token} сообщение ${first + index}`)));
      missed.push(...batch);
    }
    const lastMissed = Math.max(...missed);
    let ready!: () => void;
    const replayReady = new Promise<void>(resolve => { ready = resolve; });
    await page.exposeFunction('replayReady', ready);
    const recovered = page.evaluate(async ({ cursor, lastMissed }) => {
      const stream = await fetch('/api/v1/events', {
        headers: { 'Last-Event-ID': String(cursor) }, signal: AbortSignal.timeout(20_000)
      });
      if (!stream.ok || !stream.body) throw new Error('Поток событий недоступен');
      const reader = stream.body.getReader();
      const decoder = new TextDecoder();
      const ids: number[] = [];
      let pending = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) throw new Error('Поток завершился до сообщения из long polling');
          pending += decoder.decode(value, { stream: true });
          const frames = pending.split('\n\n');
          pending = frames.pop() ?? '';
          for (const frame of frames) {
            if (frame.startsWith('event: ready\n')) await (window as unknown as { replayReady: () => Promise<void> }).replayReady();
            const event = /^id: (\d+)\nevent: message$/m.exec(frame);
            if (!event) continue;
            const id = Number(event[1]);
            ids.push(id);
            if (id > lastMissed) return ids;
          }
        }
      } finally { await reader.cancel(); }
    }, { cursor: baseline, lastMissed });
    await Promise.race([replayReady, recovered]);
    const live = await send('Сообщение из long polling ' + token);
    expect(await recovered).toEqual([...missed.sort((left, right) => left - right), live]);
    const historyUrl = `/api/v1/messages?conversation=${baseline}`;
    const newest = (await (await b.api.get(historyUrl)).json()) as { id: number }[];
    expect(newest).toHaveLength(100);
    expect(newest[0].id).toBeGreaterThan(baseline);
    const older = (await (await b.api.get(historyUrl + '&before=' + newest[0].id)).json()) as { id: number }[];
    expect(older.map(message => message.id)).toContain(baseline);
    expect(older.at(-1)!.id).toBeLessThan(newest[0].id);
    expect((await b.api.post(`/api/v1/messages/${outside}/read`)).status()).toBe(404);
    expect(await (await c.api.get('/api/v1/messages?unread=true')).json()).not.toContainEqual(expect.objectContaining({ id: live }));

    await page.goto('/');
    const search = page.getByRole('searchbox', { name: 'Поиск по сообщениям' });
    await expect(page.getByRole('searchbox', { name: 'Поиск чатов' })).toBeVisible();
    await expect(search).toHaveCount(0);
    const directRow = page.getByRole('button', { name: 'Личная беседа: Назначающий', exact: true });
    await expect(directRow).toContainText('Сообщение из long polling ' + token);
    await expect(directRow).toHaveAccessibleDescription(/^Непрочитанных:/, { timeout: 15_000 });
    await expect(page.getByText('Выберите чат', { exact: true })).toBeVisible();
    expect((await (await b.api.get(`/api/v1/messages/${live}`)).json()).unread).toBe(true);
    const conversation = (await (await b.api.get(`/api/v1/messages/${live}`)).json()).conversation.key as string;
    const canonicalCount = async () => (await (await b.api.get('/api/v1/chat/unread')).json()).direct[conversation] as number;
    const initialUnread = await canonicalCount();
    expect(initialUnread).toBeGreaterThanOrEqual(107);
    expect((await secondSession.api.post('/api/v1/chat/read', {data: {ids: [missed[0]]}})).status()).toBe(201);
    await expect(directRow).toHaveAccessibleDescription(`Непрочитанных: ${initialUnread - 1}`);
    await b.context.setOffline(true);
    await expect(page.getByText('Восстанавливаем соединение…', { exact: true })).toBeVisible();
    const afterOffline = 'После восстановления сети ' + token;
    await send(afterOffline);
    const restarted = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.pathname === '/api/v1/events' && url.searchParams.has('after');
    });
    await b.context.setOffline(false);
    expect(new URL((await restarted).url()).searchParams.get('after')).toBe(String(live));
    await expect(directRow).toContainText(afterOffline, { timeout: 15_000 });
    await expect(directRow).toHaveAccessibleDescription(`Непрочитанных: ${initialUnread}`);

    const directHistory = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/v1/messages' && url.searchParams.has('conversation');
    });
    await directRow.click();
    const pane = page.getByRole('region', { name: 'История сообщений' });
    const initialHistory = await (await directHistory).json() as { id: number }[];
    await expect(pane.locator(`[data-message-id="${initialHistory[0].id}"]`)).toHaveCount(1);
    await expect(pane.locator(`[data-message-id="${live}"] time`)).toHaveAttribute('datetime', /^20\d\d-/);
    await expect(pane.locator(`[data-message-id="${live}"]`)).toBeInViewport();
    await expect.poll(async () => (await (await b.api.get(`/api/v1/messages/${live}`)).json()).unread).toBe(false);
    const reading = await pane.evaluate(element => {
      element.scrollTop = 64;
      element.dispatchEvent(new Event('scroll'));
      const top = element.getBoundingClientRect().top;
      const first = Array.from(element.querySelectorAll<HTMLElement>('[data-message-id]'))
        .find(message => message.getBoundingClientRect().bottom > top);
      if (!first) throw new Error('В начале прокрученной истории нет сообщения');
      return { id: first.dataset.messageId, offset: first.getBoundingClientRect().top - top };
    });
    const stableMessage = await send('Проверка чтения старой истории ' + token);
    await expect(pane.locator(`[data-message-id="${stableMessage}"]`)).toHaveCount(1);
    const jump = page.getByRole('button', { name: 'К новым сообщениям', exact: true });
    await expect(jump).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'В чате есть новые сообщения' })).toHaveCount(1);
    const offsetAfter = await pane.locator(`[data-message-id="${reading.id}"]`).evaluate(element =>
      element.getBoundingClientRect().top - element.closest('.chat-history')!.getBoundingClientRect().top);
    expect(Math.abs(offsetAfter - reading.offset)).toBeLessThanOrEqual(2);
    await expect(pane.getByRole('button', { name: 'Загрузить предыдущие' })).toHaveCount(0);
    const topReading = await pane.evaluate(element => {
      element.scrollTop = 0;
      const top = element.getBoundingClientRect().top;
      const row = element.querySelector<HTMLElement>('[data-message-id]')!;
      element.dispatchEvent(new Event('scroll'));
      return {id: row.dataset.messageId, offset: row.getBoundingClientRect().top - top};
    });
    await expect(pane.locator(`[data-message-id="${baseline}"]`)).toHaveCount(1);
    const offsetAfterPaging = await pane.locator(`[data-message-id="${topReading.id}"]`).evaluate(element =>
      element.getBoundingClientRect().top - element.closest('.chat-history')!.getBoundingClientRect().top);
    expect(Math.abs(offsetAfterPaging - topReading.offset)).toBeLessThanOrEqual(2);
    await pane.focus();
    await pane.press('End');
    await expect(pane.locator(`[data-message-id="${stableMessage}"]`)).toBeInViewport();
    await expect(jump).toHaveCount(0);
    const inputTop = await page.getByLabel('Сообщение', { exact: true }).evaluate(input => input.getBoundingClientRect().bottom);
    expect(inputTop).toBeLessThanOrEqual(await page.evaluate(() => innerHeight));

    const restoredHistory = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/v1/messages' && url.searchParams.has('conversation');
    });
    await page.reload();
    const restoredResponse = await restoredHistory;
    expect(restoredResponse.ok(), restoredResponse.ok() ? undefined : await restoredResponse.text()).toBe(true);
    await expect(pane.locator(`[data-message-id="${live}"]`)).toHaveCount(1);
    await expect(directRow).toHaveAttribute('aria-current', 'page');
    await page.getByRole('button', { name: 'Поиск по сообщениям', exact: true }).click();
    await search.fill(token);
    await page.getByRole('button', { name: 'Найти', exact: true }).click();
    const target = page.getByRole('listitem').filter({ hasText: 'Контрольная точка ' + token });
    await expect(page.getByRole('button', { name: 'Загрузить предыдущие' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Загрузить ранние чаты' })).toHaveCount(0);
    await expect(pane.locator('[data-open-message]').first()).toBeVisible({ timeout: 15_000 });
    await pane.focus();
    await pane.press('End');
    await expect(target).toBeVisible({ timeout: 15_000 });
    const laterPage = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/v1/messages' && url.searchParams.has('conversation') && url.searchParams.has('after');
    }, { timeout: 20_000 });
    await target.getByRole('button', { name: 'Открыть сообщение', exact: true }).click();
    await expect(page.getByRole('button', { name: 'К результатам', exact: true })).toBeVisible();
    await expect(pane.locator(`[data-message-id="${baseline}"]`)).toBeInViewport();
    await pane.focus();
    await pane.press('End');
    expect((await laterPage).ok()).toBe(true);
    await page.getByRole('button', { name: 'К результатам', exact: true }).click();
    await expect(target.getByRole('button', { name: 'Открыть сообщение', exact: true })).toBeFocused();
    const nextSearch = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.pathname === '/api/v1/messages' && url.searchParams.get('q') === token && !url.searchParams.has('before');
    }, { timeout: 1_500 }).then(() => true, error => {
      if (error.name !== 'TimeoutError') throw error;
      return false;
    });
    await send('Новое сообщение вне текущего поискового запроса ' + randomUUID());
    expect(await nextSearch).toBe(false);
    await expect(target).toBeVisible();

    const exactText = 'Видимое сообщение ' + randomUUID();
    const exact = await send(exactText);
    await search.fill(exactText);
    await page.getByRole('button', { name: 'Найти', exact: true }).click();
    const exactResult = page.getByRole('listitem').filter({ hasText: exactText }).getByRole('button', { name: 'Открыть сообщение' });
    await expect(exactResult).toBeVisible();
    expect((await (await b.api.get(`/api/v1/messages/${exact}`)).json()).unread).toBe(true);
    await exactResult.click();
    await expect(page.getByRole('button', { name: 'К результатам', exact: true })).toBeVisible();
    await expect(pane.locator(`[data-message-id="${exact}"]`)).toBeInViewport();
    await expect.poll(async () => (await (await b.api.get(`/api/v1/messages/${exact}`)).json()).unread).toBe(false);
    await page.getByRole('button', { name: 'К результатам', exact: true }).click();
    await expect(exactResult).toBeFocused();
    expect(await (await c.api.get('/api/v1/messages?q=' + encodeURIComponent('Контрольная точка ' + token))).json()).toEqual([]);
    await page.reload();
    expect((await (await b.api.get(`/api/v1/messages/${exact}`)).json()).unread).toBe(false);
    expect((await (await b.api.get(`/api/v1/messages/${live}`)).json()).unread).toBe(false);
  } finally {
    await Promise.all([a, b, c, secondSession].map(user => user.context.close()));
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { origin } from './smoke.mjs';

const site = new URL(origin);
assert.ok(['http:', 'https:'].includes(site.protocol) && ['localhost', '127.0.0.1'].includes(site.hostname) &&
  origin === site.origin, 'Проверка с тестовым паролем допускает только локальный E00_ORIGIN.');
const request = (path, init) => fetch(origin + '/api/v1' + path, {
  ...init, redirect: 'error', signal: AbortSignal.timeout(15_000)
});

const email = 'person-a@example.test';
const password = parseEnv(readFileSync('.env.integration', 'utf8')).E00_PERSON_A_PASSWORD;
assert.ok(password, 'Отсутствует тестовый пароль A.');
assert.equal((await request('/me')).status, 401, 'Профиль без сессии');

const login = await request('/auth/login', {
  method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password })
});
assert.equal(login.status, 201, 'Вход синтетического пользователя A');
const cookie = login.headers.getSetCookie()[0]?.split(';')[0];
assert.ok(cookie, 'Приложение не установило cookie сессии.');
const headers = { Cookie: cookie };
try {
  const profile = await request('/me', { headers });
  assert.equal(profile.status, 200, 'Профиль с сессией');
  assert.ok((await profile.json()).email === email, 'Получен профиль другой учётной записи.');

  const chat = await request('/messages', { headers });
  assert.equal(chat.status, 200, 'Чтение через Zulip API');
  assert.ok(Array.isArray(await chat.json()), 'Некорректный ответ чата.');

  const mail = await request('/mail/articles', { headers });
  assert.equal(mail.status, 200, 'Чтение через Zammad API');
  const articles = await mail.json();
  for (const mailbox of ['info@example.test', 'marketing@example.test']) {
    assert.ok(articles.some(article => article.mailbox === mailbox), `Нет тестовой статьи ящика ${mailbox}.`);
  }
} finally {
  const logout = await request('/auth/logout', { method: 'POST', headers: { ...headers, Origin: origin } });
  assert.equal(logout.status, 201, 'Выход синтетического пользователя A');
}
assert.equal((await request('/me', { headers })).status, 401, 'Профиль после выхода');
console.log('PASS T-002: вход, профиль и выход. Доступны Zulip и оба тестовых ящика Zammad.');

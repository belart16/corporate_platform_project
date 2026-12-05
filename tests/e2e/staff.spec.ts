import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const departments = '/api/v1/admin/departments';

test('US-002 только техадмин читает и редактирует справочник подразделений', async ({ playwright, request, baseURL }) => {
  const { origin, hostname } = new URL(baseURL!);
  test.skip(!['localhost', '127.0.0.1'].includes(hostname), 'Проверка использует синтетические записи локального стенда.');
  expect((await request.get(departments)).status()).toBe(401);

  const env = parseEnv(readFileSync('.env.integration', 'utf8'));
  const admin = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  const employee = await playwright.request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
  try {
    expect((await admin.post('/api/v1/auth/login', {
      data: { email: 'technician@example.test', password: env.E00_PERSON_TECH_PASSWORD }
    })).status()).toBe(201);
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
    await Promise.all([admin.post('/api/v1/auth/logout'), employee.post('/api/v1/auth/logout')]);
    await Promise.all([admin.dispose(), employee.dispose()]);
  }
});

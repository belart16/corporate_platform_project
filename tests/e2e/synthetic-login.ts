import { expect, type APIRequestContext } from '@playwright/test';
import { setTimeout as delay } from 'node:timers/promises';

export async function syntheticLogin(api: APIRequestContext, data: { email: string; password: string }) {
  let response = await api.post('/api/v1/auth/login', { data });
  if (response.status() === 429) {
    await response.dispose();
    await delay(60_000);
    response = await api.post('/api/v1/auth/login', { data });
  }
  expect(response.status()).toBe(201);
  return response;
}

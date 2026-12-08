import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  outputDir: '../../test-results/playwright',
  timeout: 120_000,
  workers: 1,
  use: {
    baseURL: process.env.E00_ORIGIN ?? 'http://localhost:15173',
    channel: process.platform === 'win32' ? 'msedge' : undefined,
    trace: 'off',
    screenshot: 'off'
  }
});

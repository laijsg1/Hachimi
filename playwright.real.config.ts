import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './apps/web/e2e-real',
  testMatch: '**/*.spec.ts',
  reporter: 'list',
  retries: 0,
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  use: {
    browserName: 'chromium',
    locale: 'zh-CN',
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
})

import { defineConfig } from '@playwright/test'

const workers = process.env.HACHIMI_FUZZ_WORKERS ? Number(process.env.HACHIMI_FUZZ_WORKERS) : 2

export default defineConfig({
  testDir: './apps/web/tests',
  testMatch: 'stateful-fuzz.spec.ts',
  reporter: 'list',
  retries: 0,
  workers,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  use: {
    browserName: 'chromium',
    locale: 'zh-CN',
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
})

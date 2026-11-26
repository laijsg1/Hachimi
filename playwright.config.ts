import { defineConfig } from '@playwright/test'

const url = 'http://127.0.0.1:4173'

export default defineConfig({
  testDir: './apps/web/tests',
  testMatch: '**/*.spec.ts',
  reporter: 'list',
  retries: 0,
  use: { baseURL: url, browserName: 'chromium', trace: 'on' },
  projects: [
    { name: 'Mac 1280×800', use: { viewport: { width: 1280, height: 800 } } },
    {
      name: 'iPhone 390×844',
      use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
    },
  ],
  webServer: {
    command: 'pnpm --filter @hachimi/web dev --host 127.0.0.1 --port 4173 --strictPort',
    url,
  },
})

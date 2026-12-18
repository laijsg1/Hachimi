import { existsSync } from 'node:fs'
import { defineConfig, devices, webkit } from '@playwright/test'

const port = Number(process.env.PLAYWRIGHT_PORT ?? process.env.HACHIMI_E2E_PORT ?? 4173)
const url = 'http://127.0.0.1:' + port
const prebuilt = process.env.HACHIMI_E2E_PREBUILT === '1'
const webCommand = prebuilt ? 'preview' : process.env.HACHIMI_E2E_DEV === '1' ? 'dev' : 'preview:e2e'
const workers = process.env.HACHIMI_E2E_WORKERS
const fullWebkit = process.env.HACHIMI_E2E_WEBKIT === '1'
const webkitPath = webkit.executablePath()
// Playwright 1.65's frozen macOS 14 WebKit build (`webkit_mac14_*_special`) rejects `Page.overrideSetting: PushAPIEnabled`.
const hasCompatibleLocalWebkit = existsSync(webkitPath) && !webkitPath.includes('webkit_mac14_')
const keyWebkitSpecs = /(?:wave2c|welcome-return|screen|apps|i18n|rich-reply)\.spec\.ts$/u

export default defineConfig({
  testDir: './apps/web/tests',
  testMatch: '**/*.spec.ts',
  testIgnore: ['**/stateful-fuzz.spec.ts'],
  reporter: 'list',
  retries: 0,
  workers: workers === undefined ? undefined : Number(workers),
  use: { baseURL: url, browserName: 'chromium', locale: 'zh-CN', trace: 'retain-on-failure' },
  projects: [
    { name: 'Mac 1280×800', use: { viewport: { width: 1280, height: 800 } } },
    {
      name: 'iPhone 390×844',
      use: {
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
        userAgent: devices['iPhone 13'].userAgent,
      },
    },
    ...(fullWebkit || hasCompatibleLocalWebkit ? [{
      name: 'iPhone WebKit 390×844',
      ...(fullWebkit ? {} : { testMatch: keyWebkitSpecs }),
      use: {
        browserName: 'webkit' as const,
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
        userAgent: devices['iPhone 13'].userAgent,
      },
    }] : []),
  ],
  webServer: {
    command: 'pnpm --filter @hachimi/web ' + webCommand + ' --host 127.0.0.1 --port ' + port + ' --strictPort',
    url,
    reuseExistingServer: !prebuilt && !process.env.CI,
  },
})

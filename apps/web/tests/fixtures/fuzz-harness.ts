import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { startFuzzProxy } from '../../../../tools/hachimi-ctl/src/fuzz-proxy.ts'
import type { FuzzProxyHandle } from '../../../../tools/hachimi-ctl/src/fuzz-proxy.ts'
import { acceptConsent, pairInSettings, waitForConnected } from './isolated-gateway.ts'
import type { Gateway } from './isolated-gateway.ts'

export const WEB_DIST_DIR = fileURLToPath(new URL('../../dist', import.meta.url))
export const FUZZ_ARTIFACT_DIR = process.env.HACHIMI_FUZZ_ARTIFACT_DIR
  ?? fileURLToPath(new URL('../../../../fuzz-artifacts', import.meta.url))

export const settingsDialog = (page: Page, locale: 'zh-CN' | 'en' = 'zh-CN') =>
  page.getByRole('dialog', { name: locale === 'en' ? 'General' : '通用', exact: true })

export const draftBox = (scope: Page | Locator, locale: 'zh-CN' | 'en' = 'zh-CN') =>
  scope.getByRole('textbox', { name: locale === 'en' ? 'Message' : '任务', exact: true })

export async function ensureWebDistBuilt() {
  try {
    await access(join(WEB_DIST_DIR, 'index.html'))
  } catch {
    throw new Error('apps/web/dist/index.html missing — run `pnpm build:web` before `pnpm fuzz:ci`')
  }
}

export async function startWebFuzzProxy(gatewayUrl: string): Promise<FuzzProxyHandle> {
  await ensureWebDistBuilt()
  return startFuzzProxy({ targetUrl: gatewayUrl, distDir: WEB_DIST_DIR })
}

export async function openViaProxy(
  page: Page,
  gateway: Pick<Gateway, 'createPairing'>,
  proxyUrl: string,
  options: { label?: string; role?: 'owner' | 'device'; deviceName?: string } = {},
) {
  const { pairing } = await gateway.createPairing({
    label: options.label ?? 'Fuzz Owner',
    role: options.role ?? 'owner',
    url: proxyUrl,
  })
  await page.goto(proxyUrl + '/')
  await acceptConsent(page)
  await page.getByRole('button', { name: '配对连接', exact: true }).click()
  if (options.deviceName) {
    await settingsDialog(page).getByRole('textbox', { name: '设备名称' }).fill(options.deviceName)
  }
  await pairInSettings(page, pairing)
  await settingsDialog(page).getByRole('button', { name: '关闭', exact: true }).click()
  await waitForConnected(page)
}

export async function switchSettings(
  page: Page,
  currentLocale: 'zh-CN' | 'en',
  changes: { theme?: 'light' | 'dark'; language?: 'zh-CN' | 'en' },
): Promise<'zh-CN' | 'en'> {
  const identityPattern = currentLocale === 'en' ? /^Hachimi, Settings & Management/u : /^Hachimi，设置与管理/u
  await page.getByRole('button', { name: identityPattern }).click()
  let activeLocale = currentLocale
  const dialog = () => settingsDialog(page, activeLocale)
  await expect(dialog()).toBeVisible()

  if (changes.theme) {
    const themeName = activeLocale === 'en' ? 'Theme' : '主题'
    await dialog().getByRole('combobox', { name: themeName, exact: true }).selectOption(changes.theme)
    await expect(page.locator('html')).toHaveAttribute('data-theme', changes.theme)
  }
  if (changes.language && changes.language !== activeLocale) {
    const langName = activeLocale === 'en' ? 'Language' : '语言'
    await dialog().getByRole('combobox', { name: langName, exact: true }).selectOption(changes.language)
    activeLocale = changes.language
    await expect(page.locator('html')).toHaveAttribute('lang', activeLocale)
  }
  const closeName = activeLocale === 'en' ? 'Close' : '关闭'
  await dialog().getByRole('button', { name: closeName, exact: true }).click()
  await expect(dialog()).toHaveCount(0)
  return activeLocale
}

export async function openCloudDesktopPanel(page: Page, locale: 'zh-CN' | 'en', mobile: boolean) {
  const desktopLabel = locale === 'en' ? 'Cloud Desktop' : '云电脑'
  if (!mobile) {
    await page.getByRole('button', { name: desktopLabel, exact: true }).click()
    return
  }
  const identityPrefix = locale === 'en' ? /^Hachimi, Settings & Management/u : /^Hachimi，设置与管理/u
  await page.getByRole('button', { name: identityPrefix }).click()
  const dialog = settingsDialog(page, locale)
  await dialog.getByRole('button', { name: locale === 'en' ? 'Open Cloud Desktop' : '打开云电脑', exact: true }).click()
}

export async function recordScenarioDuration(name: string, durationMs: number, status: 'passed' | 'failed') {
  await mkdir(FUZZ_ARTIFACT_DIR, { recursive: true })
  const filePath = join(FUZZ_ARTIFACT_DIR, 'durations.json')
  let entries: Array<{ name: string; durationMs: number; status: string; recordedAt: string }> = []
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) entries = parsed as typeof entries
  } catch {
    // First scenario recording.
  }
  entries.push({ name, durationMs, status, recordedAt: new Date().toISOString() })
  await writeFile(filePath, JSON.stringify(entries, null, 2) + '\n', 'utf8')
}

export async function captureFailureScreenshot(page: Page, info: TestInfo, tag: string) {
  const dir = join(FUZZ_ARTIFACT_DIR, 'local-screenshots')
  await mkdir(dir, { recursive: true })
  const safeTag = tag.replace(/[^a-zA-Z0-9._-]+/gu, '-')
  const path = join(dir, `failure-${safeTag}-${info.retry}.png`)
  await page.screenshot({ path, fullPage: true }).catch(() => undefined)
}

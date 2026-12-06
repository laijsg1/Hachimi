import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { pairingRedeemResponseSchema } from '@hachimi/protocol'
import { test } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'

type UiLocale = 'zh-CN' | 'en'

const uiCopy = {
  'zh-CN': {
    general: '通用',
    navLabel: '管理分类',
    sections: ['通用', '账号', '自动化', '应用', '保险库', '记忆', '关于'],
    acceptConsent: '同意并继续',
    appearance: '外观',
    languageLabel: '语言',
    languageSystem: '跟随系统',
    themeLabel: '主题',
    themeDark: '深色',
    close: '关闭',
    welcomePrompt: '今天想做什么？',
    pairAction: '配对连接',
    usePairingCode: '使用配对码',
    pairingCodeLabel: '配对码',
    confirmPair: '确认配对',
    pillUnconfigured: 'Hachimi，设置与管理，未配置',
    pillConnected: 'Hachimi，设置与管理，已连接',
    composerLabel: '任务',
  },
  en: {
    general: 'General',
    navLabel: 'Settings categories',
    sections: ['General', 'Account', 'Automation', 'Apps', 'Vault', 'Memory', 'About'],
    acceptConsent: 'Agree and Continue',
    appearance: 'Appearance',
    languageLabel: 'Language',
    languageSystem: 'System',
    themeLabel: 'Theme',
    themeDark: 'Dark',
    close: 'Close',
    welcomePrompt: 'What would you like to do today?',
    pairAction: 'Pair',
    usePairingCode: 'Use Pairing Code',
    pairingCodeLabel: 'Pairing code',
    confirmPair: 'Pair Device',
    pillUnconfigured: 'Hachimi, Settings & Management, Not Configured',
    pillConnected: 'Hachimi, Settings & Management, Connected',
    composerLabel: 'Message',
  },
} as const

function waitForConnectedInLocale(page: Page, locale: UiLocale) {
  return expect(page.getByRole('button', { name: uiCopy[locale].pillConnected, exact: true })).toBeVisible()
}

async function openGeneralSettings(page: Page, locale: UiLocale) {
  const copy = uiCopy[locale]
  await page.getByRole('button', { name: copy.pillConnected, exact: true }).or(
    page.getByRole('button', { name: copy.pillUnconfigured, exact: true }),
  ).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAccessibleName(copy.general)
  return dialog
}

async function openDotInLocale(page: Page, gateway: Pick<Gateway, 'createPairing'>, locale: UiLocale) {
  const copy = uiCopy[locale]
  const { pairing } = await gateway.createPairing({ label: 'Hachimi', role: 'owner' })
  await page.goto('/')
  await page.getByRole('button', { name: copy.acceptConsent, exact: true }).click()
  await page.getByRole('button', { name: copy.pairAction, exact: true }).click()
  const settings = page.getByRole('dialog', { name: copy.general, exact: true })
  const fallback = settings.getByRole('button', { name: copy.usePairingCode, exact: true })
  if (await fallback.isVisible()) await fallback.click()
  await settings.getByRole('textbox', { name: copy.pairingCodeLabel, exact: true }).fill(pairing)
  const redeem = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/pairing/redeem' && response.request().method() === 'POST')
  await settings.getByRole('button', { name: copy.confirmPair, exact: true }).click()
  pairingRedeemResponseSchema.parse(await (await redeem).json())
  await waitForConnectedInLocale(page, locale)
  await settings.getByRole('button', { name: copy.close, exact: true }).click()
  await expect(settings).toHaveCount(0)
}

async function expectGeneralLanguagePicker(page: Page, locale: UiLocale, expectedValue: string, expectedLabel: string) {
  const copy = uiCopy[locale]
  const dialog = page.getByRole('dialog')
  await expect(dialog).toHaveAccessibleName(copy.general)
  const appearance = dialog.getByRole('region', { name: copy.appearance, exact: true })
  await expect(appearance).toBeVisible()
  const languageSelect = appearance.getByRole('combobox', { name: copy.languageLabel, exact: true })
  await expect(languageSelect).toHaveValue(expectedValue)
  await expect(languageSelect.locator('option')).toHaveText([copy.languageSystem, '简体中文', 'English'])
  await expect(languageSelect.locator('..').locator('.theme-picker-value')).toHaveText(expectedLabel)
  return { dialog, appearance, languageSelect }
}

test.describe('系统语言自动解析与兜底', () => {
  test.describe('en-US 系统语言', () => {
    test.use({ locale: 'en-US' })

    test('首次打开以英文渲染欢迎页、头部状态与通用设置语言项', async ({ page }) => {
      await page.goto('/')
      await expect(page.locator('html')).toHaveAttribute('lang', 'en')
      await page.getByRole('button', { name: uiCopy.en.acceptConsent, exact: true }).click()
      await expect(page.getByRole('heading', { name: uiCopy.en.welcomePrompt })).toBeVisible()
      await expect(page.getByRole('button', { name: uiCopy.en.pillUnconfigured, exact: true })).toBeVisible()

      await openGeneralSettings(page, 'en')
      await expectGeneralLanguagePicker(page, 'en', 'system', 'System')
    })
  })

  test.describe('zh-TW 系统语言', () => {
    test.use({ locale: 'zh-TW' })

    test('繁体中文自动解析为简体中文渲染', async ({ page }) => {
      await page.goto('/')
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
      await page.getByRole('button', { name: uiCopy['zh-CN'].acceptConsent, exact: true }).click()
      await expect(page.getByRole('heading', { name: uiCopy['zh-CN'].welcomePrompt })).toBeVisible()
      await expect(page.getByRole('button', { name: uiCopy['zh-CN'].pillUnconfigured, exact: true })).toBeVisible()

      await openGeneralSettings(page, 'zh-CN')
      await expectGeneralLanguagePicker(page, 'zh-CN', 'system', '跟随系统')
    })
  })

  test.describe('ja-JP 未支持语言', () => {
    test.use({ locale: 'ja-JP' })

    test('未支持语言自动回退到英文渲染', async ({ page }) => {
      await page.goto('/')
      await expect(page.locator('html')).toHaveAttribute('lang', 'en')
      await page.getByRole('button', { name: uiCopy.en.acceptConsent, exact: true }).click()
      await expect(page.getByRole('heading', { name: uiCopy.en.welcomePrompt })).toBeVisible()
      await expect(page.getByRole('button', { name: uiCopy.en.pillUnconfigured, exact: true })).toBeVisible()

      await openGeneralSettings(page, 'en')
      await expectGeneralLanguagePicker(page, 'en', 'system', 'System')
    })
  })
})

test.describe('运行时语言切换不重连 WebSocket、保留草稿并持久化', () => {
  test.use({ locale: 'en-US' })

  test('System -> 简体中文 -> English 即时切换、不断流且刷新保留', async ({ page, gateway }) => {
    const wsConnections: string[] = []
    let wsCloseCount = 0
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname === '/ws') {
        wsConnections.push(socket.url())
        socket.on('close', () => {
          wsCloseCount += 1
        })
      }
    })

    await openDotInLocale(page, gateway, 'en')
    await expect.poll(() => wsConnections.length).toBeGreaterThanOrEqual(1)
    const wsCountBefore = wsConnections.length
    const wsClosesBefore = wsCloseCount

    const draftText = 'Unsent draft across language switches'
    const composer = page.getByRole('textbox', { name: uiCopy.en.composerLabel, exact: true })
    await composer.fill(draftText)
    await expect(composer).toHaveValue(draftText)

    const { dialog, languageSelect } = await (async () => {
      await openGeneralSettings(page, 'en')
      return expectGeneralLanguagePicker(page, 'en', 'system', 'System')
    })()

    // Switch System -> 简体中文
    await languageSelect.selectOption('zh-CN')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await expect(dialog).toHaveAccessibleName(uiCopy['zh-CN'].general)
    const zhNav = dialog.getByRole('navigation', { name: uiCopy['zh-CN'].navLabel, exact: true })
    for (const label of uiCopy['zh-CN'].sections) {
      await expect(zhNav.getByRole('button', { name: label, exact: true })).toBeVisible()
    }
    await expect(dialog.getByRole('button', { name: uiCopy['zh-CN'].close, exact: true })).toBeVisible()
    await expectGeneralLanguagePicker(page, 'zh-CN', 'zh-CN', '简体中文')

    // Switch 简体中文 -> English
    const zhLanguageSelect = dialog.getByRole('combobox', { name: uiCopy['zh-CN'].languageLabel, exact: true })
    await zhLanguageSelect.selectOption('en')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(dialog).toHaveAccessibleName(uiCopy.en.general)
    const enNav = dialog.getByRole('navigation', { name: uiCopy.en.navLabel, exact: true })
    for (const label of uiCopy.en.sections) {
      await expect(enNav.getByRole('button', { name: label, exact: true })).toBeVisible()
    }
    await expect(dialog.getByRole('button', { name: uiCopy.en.close, exact: true })).toBeVisible()
    await expectGeneralLanguagePicker(page, 'en', 'en', 'English')

    // Verify zero WebSocket disconnect/reconnect during language switches
    expect(wsConnections.length).toBe(wsCountBefore)
    expect(wsCloseCount).toBe(wsClosesBefore)

    // Close settings drawer and verify unsent draft is intact
    await dialog.getByRole('button', { name: uiCopy.en.close, exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(composer).toHaveValue(draftText)

    // Reload and verify language persisted as English
    await page.reload()
    await waitForConnectedInLocale(page, 'en')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.getByRole('heading', { name: uiCopy.en.welcomePrompt })).toBeVisible()
    await openGeneralSettings(page, 'en')
    await expectGeneralLanguagePicker(page, 'en', 'en', 'English')
  })
})

test.describe('多标签页语言同步与配置存储隔离', () => {
  test.use({ locale: 'zh-CN' })

  test('旧 Tab 修改语言即时同步另一 Tab，且不覆盖新 Tab 已保存的主题与网关配置', async ({ page, context, gateway }) => {
    await openDotInLocale(page, gateway, 'zh-CN')

    // Open Tab B BEFORE Tab A changes theme/preferences
    const tabB = await context.newPage()
    await tabB.goto('/')
    await waitForConnectedInLocale(tabB, 'zh-CN')
    await expect(tabB.locator('html')).toHaveAttribute('lang', 'zh-CN')

    // Tab A switches theme to dark (writing hachimi.preferences)
    const dialogA = await openGeneralSettings(page, 'zh-CN')
    await dialogA.getByRole('combobox', { name: uiCopy['zh-CN'].themeLabel, exact: true }).selectOption('dark')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    const prefsAfterTabA = await page.evaluate(() => JSON.parse(localStorage.getItem('hachimi.preferences') ?? 'null'))
    expect(prefsAfterTabA).toMatchObject({ theme: 'dark' })
    expect(typeof prefsAfterTabA.serverUrl).toBe('string')
    await dialogA.getByRole('button', { name: uiCopy['zh-CN'].close, exact: true }).click()
    await expect(dialogA).toHaveCount(0)

    // Tab B switches language to English (writing ONLY hachimi.language)
    const dialogB = await openGeneralSettings(tabB, 'zh-CN')
    await dialogB.getByRole('combobox', { name: uiCopy['zh-CN'].languageLabel, exact: true }).selectOption('en')
    await expect(tabB.locator('html')).toHaveAttribute('lang', 'en')
    await expect(dialogB).toHaveAccessibleName(uiCopy.en.general)

    // Tab A updates immediately via storage event without reload and preserves hachimi.preferences
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await waitForConnectedInLocale(page, 'en')
    await expect(page.getByRole('heading', { name: uiCopy.en.welcomePrompt })).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    const prefsAfterTabBLang = await page.evaluate(() => JSON.parse(localStorage.getItem('hachimi.preferences') ?? 'null'))
    expect(prefsAfterTabBLang).toEqual(prefsAfterTabA)
    expect(await page.evaluate(() => localStorage.getItem('hachimi.language'))).toBe('en')

    // Reload both tabs and verify both language and dark theme/preferences survived
    await Promise.all([page.reload(), tabB.reload()])
    await Promise.all([waitForConnectedInLocale(page, 'en'), waitForConnectedInLocale(tabB, 'en')])
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(tabB.locator('html')).toHaveAttribute('lang', 'en')
    await expect(tabB.locator('html')).toHaveAttribute('data-theme', 'dark')
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('hachimi.preferences') ?? 'null'))).toEqual(prefsAfterTabA)

    await tabB.close()
  })
})

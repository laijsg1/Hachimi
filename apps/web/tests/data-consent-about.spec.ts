import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { acceptConsent, navigate, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const appVersion = (JSON.parse(
  readFileSync(fileURLToPath(new URL('../../desktop/src-tauri/tauri.conf.json', import.meta.url)), 'utf8'),
) as { version: string }).version

test('首次打开展示数据共享同意门禁，未同意前零网关请求，支持关于页与撤回同意保留配对', async ({ page, gateway }) => {
  const gatewayOrigin = new URL(gateway.url).origin
  const gatewayRequests: string[] = []
  let wsAttempts = 0
  page.on('request', (request) => {
    let requestOrigin: string | undefined
    try { requestOrigin = new URL(request.url()).origin } catch { requestOrigin = undefined }
    if (requestOrigin === gatewayOrigin) gatewayRequests.push(request.url())
  })
  page.on('websocket', () => { wsAttempts += 1 })

  await page.goto('/')
  await expect(page.getByRole('heading', { name: '数据共享与隐私说明', exact: true })).toBeVisible()
  await expect(page.getByText('中转服务器不保存任何录音或转写文本', { exact: false })).toBeVisible()
  await expect(page.getByText('Composio', { exact: false })).toBeVisible()
  await expect(page.getByText('stt.hachimi-agent.com')).toHaveCount(0)
  await expect(page.getByText('composio.hachimi-agent.com')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '隐私政策', exact: true })).toBeVisible()
  const agreeButton = page.getByRole('button', { name: '同意并继续', exact: true })
  await expect(agreeButton).toBeVisible()

  // Switch language to English directly on the consent gate, then back to zh-CN
  await page.getByRole('combobox', { name: '语言', exact: true }).selectOption('en')
  await expect(page.getByRole('heading', { name: 'Data Sharing & Privacy', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Agree and Continue', exact: true })).toBeVisible()
  await page.getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-CN')
  await expect(agreeButton).toBeVisible()

  // Zero gateway requests or WS attempts before affirmative consent
  expect(gatewayRequests).toEqual([])
  expect(wsAttempts).toBe(0)

  await acceptConsent(page)

  // Unpaired home shows setup guidance, Pair Now, and Setup Guide
  await expect(page.getByText('Google Antigravity', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: '立即配对', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '查看部署指南', exact: true })).toBeVisible()

  // Reload preserves consent without re-prompting
  await page.reload()
  await expect(page.getByRole('button', { name: '立即配对', exact: true })).toBeVisible()
  await expect(agreeButton).toHaveCount(0)

  // Pair with gateway (multi-use / extended ops pairing code)
  const { pairing } = await gateway.createPairing({ label: 'Consent Test', role: 'device', ttlSeconds: 7 * 86400, maxUses: 3 })
  await page.getByRole('button', { name: '立即配对', exact: true }).click()
  await pairInSettings(page, pairing)
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()

  // Inspect Settings -> About
  await navigate(page, '关于')
  const about = page.getByRole('dialog', { name: '关于', exact: true })
  await expect(about.getByText('Hachimi', { exact: true })).toBeVisible()
  await expect(about.getByText('版本 v' + appVersion, { exact: true })).toBeVisible()
  await expect(about.getByRole('button', { name: /隐私政策/u })).toBeVisible()
  await expect(about.getByRole('button', { name: /帮助与支持/u })).toBeVisible()
  await expect(about.getByRole('button', { name: /官网与部署指南/u })).toBeVisible()
  await expect(about.getByText(/Happy Coder/u)).toBeVisible()
  await expect(about.getByText(/nanobot/u)).toBeVisible()
  await expect(about.getByText(/prompt-kit/u)).toBeVisible()

  // Withdraw consent -> returns to consent screen without deleting pairing credentials
  await about.getByRole('button', { name: '撤回数据共享同意', exact: true }).click()
  await expect(agreeButton).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('hachimi.data-consent.v1'))).toBeNull()
  expect(await page.evaluate(() => localStorage.getItem('hachimi.remote-profile'))).toBeTruthy()

  // Reloading after withdrawal stays gated with zero gateway traffic
  const requestsBeforeReload = gatewayRequests.length
  const wsBeforeReload = wsAttempts
  await page.reload()
  await expect(agreeButton).toBeVisible()
  expect(gatewayRequests.length).toBe(requestsBeforeReload)
  expect(wsAttempts).toBe(wsBeforeReload)

  // Re-accepting restores connection automatically using preserved pairing profile
  await agreeButton.click()
  await waitForConnected(page)
})

test('Mac 关于页支持检查软件更新：未签名构建优雅提示，发现新版本展示下载并重启', async ({ page }) => {
  test.skip(Boolean(page.viewportSize()?.width && page.viewportSize()!.width <= 600), '桌面客户端更新入口')
  await page.addInitScript(() => {
    let checkCount = 0
    window.__HACHIMI_DESKTOP_RUNTIME__ = {
      isDesktop: true,
      async startLocalGateway() { throw new Error('unused') },
      async stopLocalGateway() {},
      async getLocalGatewayStatus() { return null },
      async readRemoteProfile() { return null },
      async writeRemoteProfile() {},
      async deleteRemoteProfile() {},
      async openExternalUrl() {},
      async checkAppUpdate() {
        checkCount += 1
        if (checkCount === 1) {
          return { configured: false, available: false, version: null, notes: null }
        }
        return { configured: true, available: true, version: '0.2.0', notes: 'Bug fixes' }
      },
      async installAppUpdate() {},
    }
  })

  await page.goto('/')
  await acceptConsent(page)
  await navigate(page, '关于')
  const about = page.getByRole('dialog', { name: '关于', exact: true })
  await expect(about.getByText('软件更新', { exact: true })).toBeVisible()
  const checkBtn = about.getByRole('button', { name: '检查更新', exact: true })
  await checkBtn.click()
  await expect(about.getByText('自动更新仅在正式签名发布版中可用。', { exact: true })).toBeVisible()
  await checkBtn.click()
  await expect(about.getByText('发现新版本 v0.2.0。', { exact: true })).toBeVisible()
  await expect(about.getByRole('button', { name: '下载并重启', exact: true })).toBeVisible()
})

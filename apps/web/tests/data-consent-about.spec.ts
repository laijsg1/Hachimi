import { expect } from '@playwright/test'
import { acceptConsent, navigate, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test('首次打开展示数据共享同意门禁，未同意前零网关请求，支持关于页与撤回同意保留配对', async ({ page, gateway }) => {
  const gatewayRequests: string[] = []
  let wsAttempts = 0
  page.on('request', (request) => {
    if (request.url().startsWith(gateway.url)) gatewayRequests.push(request.url())
  })
  page.on('websocket', () => { wsAttempts += 1 })

  await page.goto('/')
  await expect(page.getByRole('heading', { name: '数据共享与隐私说明', exact: true })).toBeVisible()
  await expect(page.getByText('stt.hachimi-agent.com')).toBeVisible()
  await expect(page.getByText('composio.hachimi-agent.com')).toBeVisible()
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
  await expect(about.getByText('版本 v0.1.0', { exact: true })).toBeVisible()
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

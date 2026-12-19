import { unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test as base } from '@playwright/test'
import type { Locator } from '@playwright/test'
import { appsGateway } from '../../../tools/hachimi-ctl/tests/support/apps-gateway.ts'
import { createIsolation, startIsolatedServer } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { vaultUpstream } from '../../../tools/hachimi-ctl/tests/support/vault-upstream.ts'
import { launchWithPortRetry } from '../../../tools/hachimi-ctl/src/port-retry.ts'
import { assistantBubble, brokerCall, resolveBrokerApproval, sendChat } from './fixtures/broker-chat.ts'
import { issuePairing, navigate, openDot, pairingOps } from './fixtures/isolated-gateway.ts'

const password = 'playwright-login-custody-canary'
const seed = 'JBSWY3DPEHPK3PXP'
const apiSecret = 'playwright-api-custody-canary'
const nextSecret = 'playwright-api-rotated-canary'
const projected = '{"data.id":"invoice-closed-loop","data.total":175}'
const invoice = { invoice: 'r7' }
const task = '通过保险库查询账单'
const test = base.extend<{ vault: {
  url: string; createPairing: (body: Parameters<typeof issuePairing>[1]) => ReturnType<typeof issuePairing>;
  provider: Awaited<ReturnType<typeof vaultUpstream>>; lock: () => Promise<void>
} }>({
  vault: async ({}, use) => {
    const isolation = await createIsolation()
    let provider: Awaited<ReturnType<typeof vaultUpstream>> | undefined
    let server: Awaited<ReturnType<typeof startIsolatedServer>> | undefined
    let pendingServer: Awaited<ReturnType<typeof startIsolatedServer>> | undefined
    try {
      provider = await vaultUpstream(apiSecret)
      const options = await appsGateway(isolation.root, provider.url)
      const scenarioPath = join(isolation.root, 'scenario.json')
      await writeFile(scenarioPath, JSON.stringify({ steps: [], variants: [{
        channel: 'worker', startsWith: task, steps: [brokerCall('vault_op_read_invoice', projected, invoice)],
      }] }))
      const started = await launchWithPortRetry(async ({ allocatePort, captureOutput }) => {
        const port = await allocatePort()
        const nextOps = await pairingOps(port, allocatePort)
        const nextServer = await startIsolatedServer(isolation, 'http://127.0.0.1:9', {
          ...options, port, ops: nextOps, onOutput: captureOutput,
          fakeAgy: { scenarioPath, dumpPath: join(isolation.root, 'dump.json') },
        })
        pendingServer = nextServer
        return { ops: nextOps, server: nextServer }
      }, {
        cleanupAttempt: async () => {
          await pendingServer?.stop()
          pendingServer = undefined
        },
      })
      const { ops } = started
      server = started.server
      await use({ url: server.url, createPairing: (body) => issuePairing(ops, body), provider, lock: () => unlink(join(isolation.root, 'vault.keys.json')) })
    } finally {
      await server?.stop()
      await provider?.close()
      await isolation.cleanup()
    }
  },
})

test.use({ trace: 'off' })

async function remove(card: Locator, kind: '凭据' | '模板') {
  await card.getByRole('button', { name: '删除' + kind, exact: true }).click()
  await card.getByRole('button', { name: '确认删除' + kind, exact: true }).click()
  await expect(card).toHaveCount(0)
}

test.describe.configure({ timeout: 60_000 })

test('保险库只写保管登录与 TOTP，管理固定模板和授权，并显示锁定恢复状态', async ({ page, vault }, info) => {
  const received: string[] = []
  await page.route(vault.url + '/api/vault/**', async (route) => {
    const response = await route.fetch()
    received.push(await response.text())
    await route.fulfill({ response })
  })
  await openDot(page, vault)
  await navigate(page, '保险库')
  const panel = page.getByRole('dialog', { name: '保险库' })
  await expect(panel.getByRole('button', { name: '保存登录凭据' })).toBeVisible()
  await expect(panel.locator('.vault-status')).toHaveCount(0)
  await expect(panel.getByText(/密钥标识/u)).toHaveCount(0)
  await expect(panel.getByText('只写保管 · 不提供明文/验证码读取')).toBeVisible()
  const login = panel.getByRole('region', { name: '登录凭据（Agent 自动登录）', exact: true })
  await expect(login.locator('[data-pixel="focus"]')).toBeVisible()
  const loginFormBox = (await login.locator('form.apps-card').boundingBox())!
  const loginInputBox = (await login.getByLabel('凭据标签').boundingBox())!
  expect(loginInputBox.x).toBeGreaterThanOrEqual(loginFormBox.x)
  expect(loginInputBox.x + loginInputBox.width).toBeLessThanOrEqual(loginFormBox.x + loginFormBox.width)
  expect(loginInputBox.width).toBeGreaterThan(loginFormBox.width - 48)
  await login.getByLabel('凭据标签').fill('合成工作登录')
  await login.getByLabel('站点地址（可选）').fill('https://example.com/login')
  await login.getByLabel('用户名').fill('browser-fixture')
  await login.getByLabel('登录密码', { exact: true }).fill(password)
  await login.getByLabel('TOTP 种子（可选）').fill(seed)
  await login.getByRole('button', { name: '保存登录凭据' }).click()
  const loginCard = login.getByRole('region', { name: '合成工作登录' })
  await expect(loginCard.getByText('browser-fixture · https://example.com · 已保存 TOTP 种子')).toBeVisible()
  await expect(login.getByLabel('登录密码', { exact: true })).toHaveValue('')
  await expect(login.getByLabel('TOTP 种子（可选）')).toHaveValue('')
  await expect(loginCard.locator('input')).toHaveCount(0)
  await loginCard.scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('vault-login-metadata.png') })

  await panel.getByRole('button', { name: 'API 凭据与操作模板' }).click()
  const api = panel.getByRole('region', { name: 'API 凭据', exact: true })
  const apiFormBox = (await api.locator('form.apps-card').boundingBox())!
  const apiInputBox = (await api.getByLabel('凭据标签').boundingBox())!
  expect(apiInputBox.x).toBeGreaterThanOrEqual(apiFormBox.x)
  expect(apiInputBox.x + apiInputBox.width).toBeLessThanOrEqual(apiFormBox.x + apiFormBox.width)
  expect(apiInputBox.width).toBeGreaterThan(apiFormBox.width - 48)
  await api.getByLabel('凭据标签').fill('合成 API')
  await api.getByLabel('API 密钥', { exact: true }).fill(apiSecret)
  await api.getByRole('button', { name: '保存 API 凭据' }).click()
  await expect(api.getByLabel('API 密钥', { exact: true })).toHaveValue('')
  const card = api.getByRole('region', { name: '合成 API' })
  await expect(card.getByText(/凭据 v1 · \d{4}年\d{1,2}月\d{1,2}日.*\d{2}:\d{2}:\d{2}/u)).toBeVisible()

  const templates = panel.getByRole('region', { name: '固定操作模板', exact: true })
  await expect(templates.locator('[data-pixel="focus"]')).toBeVisible()
  await templates.getByLabel('模板标签').fill('查询账单')
  await templates.getByLabel('工具名称').fill('read_invoice')
  await templates.getByLabel('目标 HTTPS origin').fill(vault.provider.url)
  await templates.getByLabel('HTTP 方法').selectOption('POST')
  await templates.getByLabel('路径模板').fill('/invoices/{invoice}')
  await templates.getByLabel('工具说明').fill('读取一条账单')
  await templates.getByLabel('认证方式').selectOption('custom_header')
  await templates.getByLabel('认证请求头').fill('X-Api-Key')
  await templates.getByRole('button', { name: '添加参数' }).click()
  const param = templates.getByRole('group', { name: '参数 1' })
  await param.getByLabel('参数名').fill('invoice')
  await param.getByLabel('位置').selectOption('path')
  await param.getByLabel('最大长度（可选）').fill('24')
  await templates.getByLabel('输出字段白名单（每行一个）').fill('data.id\ndata.total')
  await templates.getByRole('button', { name: '创建未授权模板' }).click()
  const template = templates.getByRole('region', { name: '查询账单' })
  await expect(template.getByText('未授权', { exact: true })).toBeVisible()
  await template.getByRole('switch', { name: '授权给 Broker' }).click()
  await expect(template.getByText('已授权', { exact: true })).toBeVisible()
  await expect(panel).not.toContainText('#1530')
  expect(await panel.locator('.drawer-content').evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
  await expect(panel.locator('meter')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('vault-granted-operation.png') })

  await panel.getByRole('button', { name: '关闭', exact: true }).click()
  await sendChat(page, task)
  const approval = page.getByRole('group', { name: '操作确认' })
  await expect(approval.getByText('查询账单', { exact: true })).toBeVisible()
  await expect(approval).toContainText('目标服务：合成 API（' + vault.provider.url + '）')
  await expect(approval).toContainText('操作内容：查询账单（POST /invoices/r7）')
  await expect(approval).toContainText('涉及字段：invoice')
  expect(await approval.evaluate((element) => [document.documentElement, ...element.querySelectorAll('p, div'), element]
    .filter((box) => box.scrollWidth > box.clientWidth).map((box) => box.className))).toEqual([])
  expect(vault.provider.calls).toEqual([])
  await page.screenshot({ path: info.outputPath('vault-broker-approval.png') })
  await resolveBrokerApproval(page, '允许执行')
  await expect(approval).toHaveCount(0)
  await expect(assistantBubble(page)).toHaveText([projected])
  await expect(page.getByRole('list', { name: '消息' })).not.toContainText(apiSecret)
  expect(vault.provider.calls).toEqual([{ method: 'POST', path: '/invoices/r7', key: apiSecret }])
  await page.screenshot({ path: info.outputPath('vault-projected-output.png') })

  await navigate(page, '保险库')
  await panel.getByRole('button', { name: 'API 凭据与操作模板' }).click()
  await template.getByRole('switch', { name: '撤销 Broker 授权' }).click()
  await expect(template.getByText('未授权', { exact: true })).toBeVisible()
  await template.getByRole('switch', { name: '授权给 Broker' }).click()
  await expect(template.getByText('已授权', { exact: true })).toBeVisible()
  await template.getByRole('button', { name: '编辑模板' }).click()
  await template.getByLabel('目标 HTTPS origin').fill('https://api.example.com:9443')
  await template.getByRole('button', { name: '保存模板变更' }).click()
  await expect(template.getByText('未授权', { exact: true })).toBeVisible()
  await expect(template.getByText('POST https://api.example.com:9443/invoices/{invoice}')).toBeVisible()
  await card.getByRole('button', { name: '编辑 / 轮换' }).click()
  await card.getByLabel('新 API 密钥（可选）').fill(nextSecret)
  await card.getByRole('button', { name: '保存凭据变更' }).click()
  await expect(card.getByText(/凭据 v2/u)).toBeVisible()
  await remove(template, '模板')
  await remove(card, '凭据')
  await panel.getByRole('button', { name: '登录凭据（Agent 自动登录）' }).click()
  await remove(loginCard, '凭据')
  await expect(panel.getByLabel('登录密码', { exact: true })).toHaveValue('')
  await expect(page.locator('body')).not.toContainText(/playwright-(login|api)-/u)

  await expect(panel.locator('.vault-status')).toHaveCount(0)
  await panel.getByRole('button', { name: '关闭', exact: true }).click()
  await vault.lock()
  await navigate(page, '保险库')
  await expect(panel.getByRole('status')).toContainText('已锁定')
  await expect(panel.getByRole('alert')).toContainText('vault_locked')
  await expect(panel.getByRole('button', { name: '刷新保险库' })).toBeEnabled()
  await page.screenshot({ path: info.outputPath('vault-locked-recovery.png') })
  const json = received.join('\n')
  expect(json).toContain('合成工作登录')
  for (const secret of [password, seed, apiSecret, nextSecret]) {
    expect(json).not.toContain(secret)
    expect(await panel.innerHTML()).not.toContain(secret)
  }
})

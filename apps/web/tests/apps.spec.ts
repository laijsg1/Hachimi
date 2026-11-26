import { writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test as base } from '@playwright/test'
import { appsUpstream, sampleKey } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { createIsolation, startIsolatedServer } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { appsGateway } from '../../../tools/hachimi-ctl/tests/support/apps-gateway.ts'
import { navigate, openDot } from './fixtures/isolated-gateway.ts'

const assistantMarkdown = '![tracker](https://evil.example/pixel.png) ![other](//evil.example/raw.png) '
  + '![data](data:image/png;base64,AAAA) <IMG SRC="https://evil.example/html.png">\n\n'
  + '![ref][tracker-ref]\n\n[tracker-ref]: https://evil.example/reference.png'
const test = base.extend<{ apps: {
  url: string; provider: Awaited<ReturnType<typeof appsUpstream>>; lock: () => Promise<void>
} }>({
  apps: async ({}, use, info) => {
    const provider = await appsUpstream()
    const isolation = await createIsolation()
    const scenarioPath = join(isolation.root, 'scenario.json')
    const options = await appsGateway(isolation.root, provider.url)
    await writeFile(scenarioPath, JSON.stringify({ steps: [], variants: [{ channel: 'worker', startsWith: 'track',
      steps: [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: assistantMarkdown } } }],
    }] }))
    const output: string[] = []
    const server = await startIsolatedServer(isolation, 'http://127.0.0.1:9', {
      ...options, authToken: 'playwright-isolated-dot-token', onOutput: (chunk) => output.push(chunk),
      fakeAgy: { scenarioPath, dumpPath: join(isolation.root, 'dump.json') },
    })
    try {
      await use({ url: server.url, provider, lock: () => unlink(join(isolation.root, 'vault.keys.json')) })
    } finally {
      await server.stop()
      await provider.close()
      await isolation.cleanup()
      await info.attach('apps-gateway-output', { body: output.join(''), contentType: 'text/plain' })
    }
  },
})

test('助手 Markdown 降级图片，两个视口均无图片元素及外链请求', async ({ page, apps }, info) => {
  const requested: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'evil.example') requested.push(request.url())
  })
  await page.route('https://evil.example/**', (route) => route.abort())
  await openDot(page, apps.url)
  await page.getByRole('textbox', { name: '任务' }).fill('track assistant image handling')
  await page.getByRole('button', { name: '发送' }).click()
  const thread = page.getByRole('list', { name: '消息' })
  await expect(thread.getByRole('link', { name: 'tracker', exact: true })).toHaveAttribute('href', 'https://evil.example/pixel.png', { timeout: 12_000 })
  await expect(thread.getByRole('link', { name: 'ref', exact: true })).toBeVisible()
  await expect(thread.locator('img')).toHaveCount(0)
  expect(requested).toEqual([])
  await page.screenshot({ path: info.outputPath('assistant-images-blocked.png') })
})

test('应用面板创建禁用草稿、握手、授权，并管理 Composio 账号和锁定状态', async ({ page, apps }, info) => {
  await openDot(page, apps.url)
  await navigate(page, '应用')
  const panel = page.getByRole('dialog', { name: '应用' })
  const empty = panel.locator('[data-pixel="box"]')
  await expect(empty).toBeVisible()
  await expect.poll(() => empty.locator('use').evaluate((use: SVGUseElement) => use.getBBox().width)).toBeGreaterThan(0)
  if (!info.project.use.isMobile) await page.screenshot({ path: info.outputPath('desktop-modal-apps-empty.png'), animations: 'disabled' })
  const draft = panel.getByLabel('HTTPS 地址或 MCP 配置')
  await draft.fill('{"mcpServers":{"test":{"command":"npx","args":["bad"]}}}')
  await panel.getByRole('button', { name: '解析草稿' }).click()
  await expect(panel.getByRole('alert')).toContainText('仅接受远程 HTTPS MCP')
  await draft.fill(apps.provider.endpoint)
  await panel.getByRole('button', { name: '解析草稿' }).click()
  await expect(panel.getByText('草稿预览 · mcp.test · 默认停用')).toBeVisible()
  await panel.getByRole('button', { name: '保存禁用草稿' }).click()
  const server = panel.getByRole('region', { name: 'mcp.test' })
  await expect(server.getByText('已停用 · 无凭据')).toBeVisible()
  await expect(empty).toHaveCount(0)
  await expect(server.getByText('草稿', { exact: true })).toBeVisible()
  await page.screenshot({ path: info.outputPath('mcp-disabled-draft.png') })
  await server.getByRole('button', { name: '测试握手' }).click()
  await expect(server.getByText('已就绪')).toBeVisible()
  const grant = server.getByRole('switch', { name: 'read_record' })
  await expect(grant).not.toBeChecked()
  await server.getByRole('button', { name: '启用服务器' }).click()
  await expect(server.getByText('已启用 · 无凭据')).toBeVisible()
  await grant.click()
  await expect(grant).toBeChecked()
  await expect(panel).not.toContainText('#1530')
  expect(await panel.locator('.drawer-content').evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
  await expect(panel.locator('meter')).toHaveJSProperty('max', 48000)
  await expect.poll(() => panel.locator('meter').evaluate((meter: HTMLMeterElement) => meter.value)).toBeGreaterThan(0)
  await page.screenshot({ path: info.outputPath('mcp-handshake-and-grant.png') })

  await panel.getByRole('button', { name: 'Composio 应用' }).click()
  await expect(empty).toBeVisible()
  const key = panel.getByLabel('Composio 项目密钥')
  await key.fill(sampleKey)
  await expect(key).toHaveAttribute('type', 'password')
  await panel.getByRole('button', { name: '保存密钥' }).click()
  await expect(key).toHaveValue('')
  await expect(panel.getByText('项目密钥已保存 · 尾号 89AB')).toBeVisible()
  await panel.getByLabel('账号标签').fill('工作 GitHub')
  await panel.getByRole('button', { name: '添加账号' }).click()
  const account = panel.getByRole('region', { name: '工作 GitHub' })
  await account.getByRole('button', { name: '启动 OAuth' }).click()
  await expect(account.getByRole('link', { name: '在浏览器授权' })).toBeVisible()
  await account.getByLabel('粘贴 OAuth 回调 URL').fill(apps.provider.composioCallback().href)
  await account.getByRole('button', { name: '完成授权' }).click()
  await account.getByRole('button', { name: '同步工具' }).click()
  const read = account.getByRole('switch', { name: 'GITHUB_GET_A_REPOSITORY' })
  await expect(read).not.toBeChecked()
  await read.click()
  await expect(read).toBeChecked()
  await expect(account.getByText('写入 · 需审批')).toBeVisible()
  expect(await panel.innerText()).not.toContain(sampleKey)
  await page.screenshot({ path: info.outputPath('composio-connected-account.png') })
  await account.getByRole('button', { name: '断开此账号' }).click()
  await expect(account.getByText('需重连')).toBeVisible()

  await apps.lock()
  await panel.getByRole('button', { name: '刷新应用' }).click()
  await expect(panel.getByRole('alert')).toContainText('vault_locked')
  await page.screenshot({ path: info.outputPath('apps-vault-locked.png') })
})

import { writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { appOauthStartSchema, mcpAppsSchema } from '@hachimi/protocol'
import { expect, test as base } from '@playwright/test'
import { appsUpstream, canary, projectedRead, projectedWrite, sampleKey } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { createIsolation, startIsolatedServer } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { appsGateway } from '../../../tools/hachimi-ctl/tests/support/apps-gateway.ts'
import { assistantBubble, brokerCall, resolveBrokerApproval, sendChat } from './fixtures/broker-chat.ts'
import { freePort, issuePairing, navigate, openDot, pairingOps } from './fixtures/isolated-gateway.ts'

const assistantMarkdown = '![tracker](https://evil.example/pixel.png) ![other](//evil.example/raw.png) '
  + '![data](data:image/png;base64,AAAA) <IMG SRC="https://evil.example/html.png">\n\n'
  + '![ref][tracker-ref]\n\n[tracker-ref]: https://evil.example/reference.png'
const test = base.extend<{ apps: {
  url: string; createPairing: (body: Parameters<typeof issuePairing>[1]) => ReturnType<typeof issuePairing>;
  provider: Awaited<ReturnType<typeof appsUpstream>>; request: (path: string, method?: string, body?: object) => Promise<Response>; lock: () => Promise<void>
} }>({
  apps: async ({}, use, info) => {
    const port = await freePort()
    const callback = 'http://127.0.0.1:' + port + '/mcp-oauth/callback'
    const provider = await appsUpstream(callback)
    const isolation = await createIsolation()
    const scenarioPath = join(isolation.root, 'scenario.json')
    const options = await appsGateway(isolation.root, provider.url, callback)
    const variants = [
      { startsWith: '接入自定义 MCP', steps: [{
        ...brokerCall('add_mcp_server', '', { text: provider.endpoint }, 'workbench'),
        expectPrefix: '{"id":',
      }] },
      { startsWith: 'track', steps: [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: assistantMarkdown } } }] },
      { startsWith: '读取远程记录', steps: [brokerCall('read_record', projectedRead)] },
      { startsWith: '拒绝写入远程记录', steps: [brokerCall('write_record', 'HTTP 403', { name: 'rejected' })] },
      { startsWith: '批准写入远程记录', steps: [brokerCall('write_record', projectedWrite, { name: 'approved' })] },
      { startsWith: '读取 GitHub 仓库', steps: [brokerCall('GITHUB_GET_A_REPOSITORY', projectedRead, { repository: 'fixture' }, 'hachimi_1')] },
      { startsWith: '创建 GitHub 议题', steps: [brokerCall('GITHUB_CREATE_AN_ISSUE', projectedWrite, { repository: 'fixture' }, 'hachimi_1')] },
    ]
    await writeFile(scenarioPath, JSON.stringify({ steps: [], variants: variants.map((variant) => ({ channel: 'worker', ...variant })) }))
    const output: string[] = []
    const ops = await pairingOps(port)
    const server = await startIsolatedServer(isolation, 'http://127.0.0.1:9', {
      ...options, port, ops, onOutput: (chunk) => output.push(chunk),
      fakeAgy: { scenarioPath, dumpPath: join(isolation.root, 'dump.json') },
    })
    try {
      await use({ url: server.url, createPairing: (body) => issuePairing(ops, body), provider, request: (path, method = 'GET', body) => fetch(server.url + '/api/' + path, {
        method, headers: { authorization: 'Bearer ' + server.authToken, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      }), lock: () => unlink(join(isolation.root, 'vault.keys.json')) })
    } finally {
      await server.stop()
      await provider.close()
      await isolation.cleanup()
      await info.attach('apps-gateway-output', { body: output.join(''), contentType: 'text/plain' })
    }
  },
})

test.describe.configure({ timeout: 60_000 })

test('助手 Markdown 降级图片，两个视口均无图片元素及外链请求', async ({ page, apps }, info) => {
  const requested: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'evil.example') requested.push(request.url())
  })
  await page.route('https://evil.example/**', (route) => route.abort())
  await openDot(page, apps)
  await page.getByRole('textbox', { name: '任务' }).fill('track assistant image handling')
  await page.getByRole('button', { name: '发送' }).click()
  const thread = page.getByRole('list', { name: '消息' })
  await expect(thread.getByRole('link', { name: 'tracker', exact: true })).toHaveAttribute('href', 'https://evil.example/pixel.png', { timeout: 12_000 })
  await expect(thread.getByRole('link', { name: 'ref', exact: true })).toBeVisible()
  await expect(thread.locator('img')).toHaveCount(0)
  expect(requested).toEqual([])
  await page.screenshot({ path: info.outputPath('assistant-images-blocked.png') })
})

test('从聊天接入自定义 MCP，应用预览可在首个 Composio 密钥保存后直接添加工具包', async ({ page, context, apps }, info) => {
  await openDot(page, apps)
  await navigate(page, '应用')
  const panel = page.getByRole('dialog', { name: '应用' })
  const preview = panel.getByRole('list', { name: '常用应用' })
  await expect(panel).toContainText('如需接入自定义 MCP 服务器，直接在对话框把地址或配置发给 Hachimi 即可。')
  await expect(panel.getByRole('group', { name: '应用类型' })).toHaveCount(0)
  await expect(panel.getByLabel('HTTPS 地址或 MCP 配置')).toHaveCount(0)
  await expect(preview.getByRole('button')).toHaveText(['Gmail', 'Google Calendar', 'GitHub', 'Notion', 'Slack', 'Linear'])
  await expect(panel).toContainText('Hachimi 由你自己托管')
  await preview.getByRole('button', { name: 'Gmail', exact: true }).click()
  await expect(panel.getByLabel('Composio 项目密钥')).toBeFocused()
  await page.screenshot({ path: info.outputPath('composio-preview.png') })
  await panel.getByRole('button', { name: '关闭', exact: true }).click()

  await sendChat(page, '接入自定义 MCP ' + apps.provider.endpoint)
  await expect(page.getByRole('group', { name: '操作确认' })).toContainText(apps.provider.endpoint)
  expect(apps.provider.requests).toHaveLength(0)
  await resolveBrokerApproval(page, '允许一次')
  const mcp = async () => mcpAppsSchema.parse(await (await apps.request('apps/mcp')).json()).servers[0]
  await expect.poll(async () => (await mcp())?.status).toBe('ready')
  expect(await mcp()).toMatchObject({ endpoint: apps.provider.endpoint, enabled: false })
  await expect(assistantBubble(page).last()).toContainText(apps.provider.endpoint)
  const path = 'apps/mcp/' + (await mcp())!.id
  const start = appOauthStartSchema.parse(await (await apps.request(path + '/oauth/start', 'POST')).json())
  const callback = apps.provider.mcpCallback(start.authorizeUrl)
  expect(callback.origin).toBe(apps.url)
  const callbackPage = await context.newPage()
  const completed = await callbackPage.goto(callback.href)
  expect(completed?.status()).toBe(200)
  expect(completed?.request().method()).toBe('GET')
  expect(await completed?.request().headerValue('authorization')).toBeNull()
  expect(apps.provider.tokenRequests).toHaveLength(1)
  await expect(callbackPage.getByRole('heading', { name: '应用授权已完成' })).toBeVisible()
  await callbackPage.close()
  expect((await apps.request(path + '/test', 'POST')).ok).toBe(true)
  expect((await apps.request(path, 'PATCH', { enabled: true })).ok).toBe(true)
  expect((await apps.request(path + '/tools', 'PATCH', {
    tools: ['read_record', 'write_record'].map((name) => ({ name, granted: true })),
  })).ok).toBe(true)

  const approval = page.getByRole('group', { name: '操作确认' })
  const assistant = assistantBubble(page)
  const approvals: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/resolve')) approvals.push(request.url())
  })
  const executed = () => apps.provider.requests.filter(({ path, body }) => path === '/mcp' && body.includes('"method":"tools/call"'))
  await sendChat(page, '读取远程记录')
  await expect(assistant.last()).toHaveText(projectedRead)
  await expect(approval).toHaveCount(0)
  expect(approvals).toEqual([])
  expect(executed()).toEqual([expect.objectContaining({ authorization: 'Bearer ' + canary, body: expect.stringContaining('read_record') })])

  for (const [task, action, result] of [
    ['拒绝写入远程记录', '拒绝', 'HTTP 403'],
    ['批准写入远程记录', '允许一次', projectedWrite],
  ] as const) {
    await sendChat(page, task)
    await expect(approval.getByText('write_record', { exact: true })).toBeVisible()
    await expect(approval).toContainText(new URL(apps.provider.endpoint).host)
    await expect(approval).toContainText('字段 name')
    expect(executed()).toHaveLength(1)
    await page.screenshot({ path: info.outputPath(action === '拒绝' ? 'mcp-reject.png' : 'mcp-approve.png') })
    await resolveBrokerApproval(page, action)
    await expect(approval).toHaveCount(0)
    await expect(assistant.last()).toHaveText(result)
  }
  expect(executed()).toHaveLength(2)
  expect(JSON.parse(executed()[1]!.body).params).toEqual({ name: 'write_record', arguments: { name: 'approved' } })
  await expect(assistant.last()).not.toContainText(canary)

  await navigate(page, '应用')
  const key = panel.getByLabel('Composio 项目密钥')
  await key.fill(sampleKey)
  await expect(key).toHaveAttribute('type', 'password')
  await panel.getByRole('button', { name: '保存密钥' }).click()
  await expect(key).toHaveValue('')
  await expect(panel.getByText('项目密钥已保存 · 尾号 89AB')).toBeVisible()
  const toolkit = panel.getByLabel('工具包标识')
  await toolkit.fill('slack')
  await panel.getByLabel('账号标签').fill('工作 Slack')
  await panel.getByRole('button', { name: '添加账号' }).click()
  await expect(panel.getByRole('region', { name: '工作 Slack' }).getByText('slack', { exact: true })).toBeVisible()
  await preview.getByRole('button', { name: 'GitHub', exact: true }).click()
  await expect(toolkit).toHaveValue('github')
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
  const issue = account.getByRole('switch', { name: 'GITHUB_CREATE_AN_ISSUE' })
  await issue.click()
  await expect(issue).toBeChecked()
  await expect(toolkit).toBeEditable()
  await expect(panel.getByText(/解锁工具目录/u)).toHaveCount(0)
  expect(await panel.innerText()).not.toContain(sampleKey)
  expect(await panel.locator('.drawer-content').evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
  await expect(panel.locator('meter')).toHaveJSProperty('max', 48000)
  await page.screenshot({ path: info.outputPath('composio-connected-account.png') })
  await panel.getByRole('button', { name: '关闭', exact: true }).click()

  const composioCalls = () => apps.provider.requests.filter(({ path }) => path.startsWith('/api/v3.1/tools/execute/'))
  await sendChat(page, '读取 GitHub 仓库')
  await expect(assistant.last()).toHaveText(projectedRead)
  await expect(approval).toHaveCount(0)
  expect(approvals).toHaveLength(2)
  expect(composioCalls().map(({ path }) => path)).toEqual(['/api/v3.1/tools/execute/GITHUB_GET_A_REPOSITORY'])
  await sendChat(page, '创建 GitHub 议题')
  await expect(approval).toContainText('GITHUB_CREATE_AN_ISSUE')
  await expect(approval).toContainText('字段 repository')
  expect(composioCalls()).toHaveLength(1)
  await resolveBrokerApproval(page, '允许一次')
  await expect(approval).toHaveCount(0)
  await expect(assistant.last()).toHaveText(projectedWrite)
  expect(composioCalls().map(({ path }) => path)).toEqual([
    '/api/v3.1/tools/execute/GITHUB_GET_A_REPOSITORY', '/api/v3.1/tools/execute/GITHUB_CREATE_AN_ISSUE',
  ])
  await expect(page.getByRole('list', { name: '消息' })).not.toContainText(new RegExp(canary + '|' + sampleKey, 'u'))

  await navigate(page, '应用')
  await account.getByRole('button', { name: '断开此账号' }).click()
  await expect(account.getByText('需重连')).toBeVisible()

  await apps.lock()
  await panel.getByRole('button', { name: '刷新应用' }).click()
  await expect(panel.getByRole('alert')).toContainText('vault_locked')
  await page.screenshot({ path: info.outputPath('apps-vault-locked.png') })
})

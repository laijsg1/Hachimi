import { writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { appOauthStartSchema, composioAppsSchema, mcpAppsSchema } from '@hachimi/protocol'
import { expect, test as base } from '@playwright/test'
import { appsUpstream, canary, projectedRead, projectedWrite, sampleKey } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { createIsolation, startIsolatedServer } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import {
  composioBrokerFixture, managedRead, managedReadResult, managedWrite, managedWriteResult,
} from '../../../tools/hachimi-ctl/tests/support/composio-broker.ts'
import { appsGateway } from '../../../tools/hachimi-ctl/tests/support/apps-gateway.ts'
import { launchWithPortRetry } from '../../../tools/hachimi-ctl/src/port-retry.ts'
import { assistantBubble, brokerCall, resolveBrokerApproval, sendChat } from './fixtures/broker-chat.ts'
import { issuePairing, navigate, openDot, pairingOps } from './fixtures/isolated-gateway.ts'

const assistantMarkdown = '![tracker](https://evil.example/pixel.png) ![other](//evil.example/raw.png) '
  + '![data](data:image/png;base64,AAAA) <IMG SRC="https://evil.example/html.png">\n\n'
  + '![ref][tracker-ref]\n\n[tracker-ref]: https://evil.example/reference.png'
const test = base.extend<{
  useManagedBroker: boolean; managedBroker?: Awaited<ReturnType<typeof composioBrokerFixture>>; apps: {
  url: string; createPairing: (body: Parameters<typeof issuePairing>[1]) => ReturnType<typeof issuePairing>;
  enableWriteFor: (id: string) => Promise<void>;
  provider: Awaited<ReturnType<typeof appsUpstream>>; request: (path: string, method?: string, body?: object) => Promise<Response>; lock: () => Promise<void>
} }>({
  useManagedBroker: [false, { option: true }],
  managedBroker: async ({ useManagedBroker }, use) => {
    const broker = useManagedBroker ? await composioBrokerFixture() : undefined
    try { await use(broker) } finally { await broker?.close() }
  },
  apps: async ({ managedBroker }, use, info) => {
    const isolation = await createIsolation()
    const scenarioPath = join(isolation.root, 'scenario.json')
    let providerEndpoint = ''
    const buildVariants = (endpoint: string) => [
      { startsWith: '接入自定义 MCP', steps: [{
        ...brokerCall('add_mcp_server', '', { text: endpoint }, 'hachimi_workbench'),
        expectPrefix: '{"id":',
      }] },
      { startsWith: 'track', steps: [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: assistantMarkdown } } }] },
      { startsWith: '读取远程记录', steps: [brokerCall('read_record', projectedRead)] },
      { startsWith: '拒绝写入远程记录', steps: [brokerCall('write_record', 'HTTP 403', { name: 'rejected' })] },
      { startsWith: '批准写入远程记录', steps: [brokerCall('write_record', projectedWrite, { name: 'approved' })] },
      { startsWith: '读取 GitHub 仓库', steps: [brokerCall(managedRead, managedBroker ? managedReadResult : projectedRead, { repository: 'fixture' })] },
      { startsWith: '创建 GitHub 议题', steps: [brokerCall(managedWrite, managedBroker ? managedWriteResult : projectedWrite, { repository: 'fixture' })] },
    ]
    function writeScenario(extra: ReturnType<typeof buildVariants> = []) {
      const variants = [...buildVariants(providerEndpoint), ...extra].map((variant) => ({ channel: 'worker', ...variant }))
      return writeFile(scenarioPath, JSON.stringify({ steps: [], variants }))
    }
    function enableWriteFor(id: string) {
      return writeScenario([{ startsWith: '请允许 GitHub 创建议题', steps: [{
        ...brokerCall('grant_connected_app_tools', '', { id, grants: { tools: [{ name: managedWrite, granted: true }] } },
          'hachimi_workbench'),
        expectPrefix: '{"id":',
      }] }])
    }
    const output: string[] = []
    let pendingProvider: Awaited<ReturnType<typeof appsUpstream>> | undefined
    let pendingServer: Awaited<ReturnType<typeof startIsolatedServer>> | undefined
    let provider: Awaited<ReturnType<typeof appsUpstream>> | undefined
    let server: Awaited<ReturnType<typeof startIsolatedServer>> | undefined
    try {
      const started = await launchWithPortRetry(async ({ allocatePort, captureOutput }) => {
        const port = await allocatePort()
        const callback = 'http://127.0.0.1:' + port + '/mcp-oauth/callback'
        const nextProvider = await appsUpstream(callback)
        pendingProvider = nextProvider
        providerEndpoint = nextProvider.endpoint
        await writeScenario()
        const options = await appsGateway(isolation.root, nextProvider.url, callback)
        const nextOps = await pairingOps(port, allocatePort)
        const nextServer = await startIsolatedServer(isolation, 'http://127.0.0.1:9', {
          ...options, composioBrokerUrl: managedBroker?.url, port, ops: nextOps, onOutput: captureOutput,
          fakeAgy: { scenarioPath, dumpPath: join(isolation.root, 'dump.json') },
        })
        pendingServer = nextServer
        return { ops: nextOps, provider: nextProvider, server: nextServer }
      }, {
        onAttemptOutput: (chunk) => output.push(chunk),
        cleanupAttempt: async () => {
          await pendingServer?.stop()
          pendingServer = undefined
          await pendingProvider?.close()
          pendingProvider = undefined
        },
      })
      const { ops, provider: activeProvider, server: activeServer } = started
      provider = activeProvider
      server = activeServer
      await use({
        url: activeServer.url,
        enableWriteFor,
        createPairing: (body) => issuePairing(ops, body),
        provider: activeProvider,
        request: (path, method = 'GET', body) => fetch(activeServer.url + '/api/' + path, {
          method,
          headers: { authorization: 'Bearer ' + activeServer.authToken, 'content-type': 'application/json' },
          body: body && JSON.stringify(body),
        }),
        lock: () => unlink(join(isolation.root, 'vault.keys.json')),
      })
    } finally {
      await server?.stop()
      await provider?.close()
      await isolation.cleanup()
      await info.attach('apps-gateway-output', { body: output.join(''), contentType: 'text/plain' })
    }
  },
})

async function grantWrite(page: Parameters<typeof sendChat>[0], apps: {
  request: (path: string) => Promise<Response>
  enableWriteFor: (id: string) => Promise<void>
}, label: string, screenshot: string) {
  async function account() {
    const { accounts } = composioAppsSchema.parse(await (await apps.request('apps/composio')).json())
    return accounts.find((entry) => entry.label === label)!
  }
  const writeTool = async () => (await account()).tools.find(({ name }) => name === managedWrite)
  expect((await account()).tools.find(({ name }) => name === managedRead)).toMatchObject({ granted: true, access: 'read' })
  expect(await writeTool()).toMatchObject({ granted: false, access: 'write' })
  await apps.enableWriteFor((await account()).id)
  await sendChat(page, '请允许 GitHub 创建议题')
  const approval = page.getByRole('group', { name: '操作确认' })
  await expect(approval).toContainText('修改「' + label + '」的写入工具权限')
  await expect(approval).toContainText(managedWrite + '（执行前确认）')
  expect(await writeTool()).toMatchObject({ granted: false })
  await page.screenshot({ path: screenshot })
  await resolveBrokerApproval(page, '允许执行')
  await expect.poll(writeTool).toMatchObject({ granted: true, access: 'write' })
  await expect(approval).toHaveCount(0)
}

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
  await expect(panel.getByRole('button', { name: '连接应用', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(panel.getByRole('searchbox')).toHaveCount(1)
  await expect(panel.getByRole('searchbox', { name: '搜索应用' })).toBeVisible()
  await expect(panel.getByText(/把地址或配置发给 Hachimi/u)).toHaveCount(0)
  await expect(panel.locator('meter')).toHaveCount(0)
  await panel.getByRole('button', { name: '自定义 MCP', exact: true }).click()
  await expect(panel.getByText(/把地址或配置发给 Hachimi/u)).toBeVisible()
  await expect(panel.getByRole('searchbox', { name: '搜索工具' })).toHaveCount(0)
  await expect(panel.getByRole('region', { name: '自定义 MCP 服务器' })).toBeVisible()
  await expect(panel.locator('meter')).toHaveCount(0)
  await panel.getByRole('button', { name: '连接应用', exact: true }).click()
  await expect(panel.getByLabel('HTTPS 地址或 MCP 配置')).toHaveCount(0)
  await expect(preview.getByRole('button')).toHaveText(['Gmail', 'Google Calendar', 'GitHub', 'Notion', 'Slack', 'Linear'])
  await preview.getByRole('button', { name: 'Gmail', exact: true }).click()
  await expect(panel.getByLabel('Composio 项目密钥')).toBeFocused()
  await page.screenshot({ path: info.outputPath('composio-preview.png') })
  await panel.getByRole('button', { name: '关闭', exact: true }).click()

  await sendChat(page, '接入自定义 MCP ' + apps.provider.endpoint)
  const mcp = async () => mcpAppsSchema.parse(await (await apps.request('apps/mcp')).json()).servers[0]
  await expect.poll(async () => (await mcp())?.status).toBe('ready')
  await expect(page.getByRole('group', { name: '操作确认' })).toHaveCount(0)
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

  await navigate(page, '应用')
  await panel.getByRole('button', { name: '自定义 MCP', exact: true }).click()
  const serverCard = panel.getByRole('region', { name: '自定义 MCP 服务器' }).getByRole('region').first()
  await expect(serverCard.getByRole('switch')).toHaveCount(1)
  await expect(serverCard.getByRole('button', { name: /全部启用|全部停用|审批模式/u })).toHaveCount(0)
  const detailsToggle = serverCard.getByText('查看详情（4）', { exact: true })
  await expect(detailsToggle).toBeVisible()
  await detailsToggle.click()
  const toolList = serverCard.getByRole('list', { name: '工具列表' })
  await expect(toolList.getByRole('listitem')).toHaveText(['read_record', 'write_record', 'error_record', 'redirect_record'])
  await expect(toolList.getByRole('switch')).toHaveCount(0)
  await panel.getByRole('button', { name: '关闭', exact: true }).click()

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
    ['批准写入远程记录', '允许执行', projectedWrite],
  ] as const) {
    await sendChat(page, task)
    await expect(approval.getByText('write_record', { exact: true })).toBeVisible()
    await expect(approval).toContainText(new URL(apps.provider.endpoint).host)
    await expect(approval).toContainText('涉及字段：name')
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
  await panel.getByText('高级：使用自定义 Composio 密钥', { exact: true }).click()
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
  await expect(panel.getByRole('region', { name: '工作 Slack' })).toBeVisible()
  await preview.getByRole('button', { name: 'GitHub', exact: true }).click()
  await expect(toolkit).toHaveValue('github')
  await panel.getByLabel('账号标签').fill('工作 GitHub')
  await panel.getByRole('button', { name: '添加账号' }).click()
  const account = panel.getByRole('region', { name: '工作 GitHub' })
  await account.getByRole('button', { name: '启动 OAuth' }).click()
  await expect(account.getByRole('button', { name: '在浏览器授权' })).toBeVisible()
  await account.getByLabel('粘贴 OAuth 回调 URL').fill(apps.provider.composioCallback().href)
  await account.getByRole('button', { name: '完成授权' }).click()
  await expect(account.getByText('已连接', { exact: true })).toBeVisible()
  await expect(account.getByRole('switch')).toHaveCount(0)
  await expect(account.getByRole('button', { name: '同步工具' })).toHaveCount(0)
  await expect(toolkit).toBeEditable()
  expect(await panel.innerText()).not.toContain(sampleKey)
  expect(await panel.locator('.drawer-content').evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
  await expect(panel.locator('meter')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('composio-connected-account.png') })
  await panel.getByRole('button', { name: '关闭', exact: true }).click()

  await grantWrite(page, apps, '工作 GitHub', info.outputPath('composio-chat-grant.png'))
  const composioCalls = () => apps.provider.requests.filter(({ path }) => path.startsWith('/api/v3.1/tools/execute/'))
  await sendChat(page, '读取 GitHub 仓库')
  await expect(assistant.last()).toHaveText(projectedRead)
  await expect(approval).toHaveCount(0)
  expect(approvals).toHaveLength(3)
  expect(composioCalls().map(({ path }) => path)).toEqual(['/api/v3.1/tools/execute/GITHUB_GET_A_REPOSITORY'])
  await sendChat(page, '创建 GitHub 议题')
  await expect(approval).toContainText('GITHUB_CREATE_AN_ISSUE')
  await expect(approval).toContainText('涉及字段：repository')
  expect(composioCalls()).toHaveLength(1)
  await resolveBrokerApproval(page, '允许执行')
  await expect(approval).toHaveCount(0)
  await expect(assistant.last()).toHaveText(projectedWrite)
  expect(composioCalls().map(({ path }) => path)).toEqual([
    '/api/v3.1/tools/execute/GITHUB_GET_A_REPOSITORY', '/api/v3.1/tools/execute/GITHUB_CREATE_AN_ISSUE',
  ])
  await expect(page.getByRole('list', { name: '消息' })).not.toContainText(new RegExp(canary + '|' + sampleKey, 'u'))

  await navigate(page, '应用')
  await account.getByRole('button', { name: /工作 GitHub/u }).click()
  await account.getByRole('button', { name: '断开连接' }).click()
  await expect(account.getByText('需重连')).toBeVisible()

  await panel.getByRole('button', { name: '关闭', exact: true }).click()
  await apps.lock()
  await navigate(page, '应用')
  await expect(panel.getByRole('alert')).toContainText('vault_locked')
  await page.screenshot({ path: info.outputPath('apps-vault-locked.png') })
})

test.describe('Composio 托管模式', () => {
  test.use({ useManagedBroker: true })

  test('缓存校验返回保险库锁定时立即清除应用并禁用写入', async ({ page, apps }) => {
    await openDot(page, apps)
    await navigate(page, '应用')
    const panel = page.getByRole('dialog', { name: '应用' })
    await expect(panel.getByRole('list', { name: '应用目录' }).getByRole('heading')).toHaveCount(7)
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await page.route((url) => url.pathname === '/api/apps/composio', async (route) => {
      await route.fulfill({ status: 423, contentType: 'application/json', body: JSON.stringify({ error: 'vault_locked' }) })
    })
    await navigate(page, '应用')
    await expect(panel.getByText(/vault_locked/u)).toBeVisible()
    await expect(panel.getByRole('list', { name: '应用目录' })).toHaveCount(0)
    await expect(panel.getByRole('button', { name: '连接', exact: true })).toHaveCount(0)
  })

  test('打开应用即搜索实时目录，一键 OAuth 后从聊天执行工具', async ({ page, context, apps, managedBroker }, info) => {
    const broker = managedBroker!
    const writes: string[] = []
    page.on('request', (request) => {
      if (/\/api\/apps\/composio\/key$/u.test(new URL(request.url()).pathname)) writes.push(request.method())
    })
    await context.route('https://connect.composio.dev/link/**', async (route) => {
      const callback = broker.callback(route.request().url())
      await route.fulfill({ status: 302, headers: { location: callback.href } })
    })

    await openDot(page, apps)
    await navigate(page, '应用')
    const panel = page.getByRole('dialog', { name: '应用' })
    const catalog = panel.getByRole('list', { name: '应用目录' })
    await expect(catalog.getByRole('heading')).toHaveText(['Gmail', 'Google Calendar', 'GitHub', 'Notion', 'Slack', 'Linear', 'Asana'])
    await expect(catalog.locator('h3 svg')).toHaveCount(7)
    await expect(panel.getByLabel('Composio 项目密钥')).toBeHidden()
    await expect(catalog.getByRole('button', { name: '连接', exact: true })).toHaveCount(7)
    await page.screenshot({ path: info.outputPath('managed-catalog.png') })

    const releaseValidation = Promise.withResolvers<void>()
    const validationStarted = Promise.withResolvers<void>()
    const validationUrl = (url: URL) => url.pathname === '/api/apps/composio'
    await page.route(validationUrl, async (route) => {
      validationStarted.resolve()
      await releaseValidation.promise
      await route.continue()
    }, { times: 1 })
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await navigate(page, '应用')
    await validationStarted.promise
    try {
      await expect(catalog.getByRole('heading')).toHaveCount(7)
      await expect(panel.getByText('正在读取应用…')).toHaveCount(0)
      await expect(panel.getByText('搜索中…')).toHaveCount(0)
      await expect(catalog.getByRole('button', { name: '连接', exact: true }).first()).toBeDisabled()
    } finally { releaseValidation.resolve() }
    await expect(catalog.getByRole('button', { name: '连接', exact: true }).first()).toBeEnabled()
    const forced = page.waitForRequest((request) => {
      const url = new URL(request.url())
      return url.pathname === '/api/apps/composio' && url.searchParams.get('refresh') === '1'
    })
    const ambientRefresh = page.waitForRequest((request) => {
      const url = new URL(request.url())
      return url.pathname === '/api/ambient' && url.searchParams.get('v') === '2'
    })
    const segments = panel.getByRole('group', { name: '应用类型' })
    const connectedTab = segments.getByRole('button', { name: '连接应用', exact: true })
    await expect(segments.getByRole('button')).toHaveCount(2)
    await expect(segments.getByRole('button', { name: '刷新', exact: true })).toHaveCount(0)
    await expect(connectedTab).toHaveAttribute('aria-pressed', 'true')
    await panel.getByRole('button', { name: '刷新', exact: true }).click()
    await Promise.all([forced, ambientRefresh])
    await expect(connectedTab).toHaveAttribute('aria-pressed', 'true')

    const search = panel.getByRole('searchbox', { name: '搜索应用' })
    const releaseSearch = Promise.withResolvers<void>()
    await page.route((url) => url.pathname.endsWith('/composio/toolkits') && url.searchParams.get('q') === 'Asana', async (route) => {
      await releaseSearch.promise
      await route.continue()
    })
    const fullHeight = (await catalog.boundingBox())!.height
    try {
      await search.fill('Asana')
      await expect(panel.getByRole('status')).toHaveText('搜索中…')
      await expect(catalog.getByRole('heading')).toHaveCount(7)
      expect((await catalog.boundingBox())!.height).toBe(fullHeight)
      await expect(search).toBeFocused()
      await page.screenshot({ path: info.outputPath('managed-catalog-searching.png') })
    } finally { releaseSearch.resolve() }
    await expect(catalog.getByRole('heading')).toHaveText(['Asana'])
    await search.fill('Custom')
    await expect(panel.getByText('没有找到应用。')).toBeVisible()
    await search.fill('Asana')
    await expect(catalog.getByRole('heading')).toHaveText(['Asana'])
    await search.fill('GitHub')
    const github = catalog.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'GitHub' }) })
    await expect(catalog.getByRole('heading')).toHaveText(['GitHub'])
    const [oauth] = await Promise.all([
      context.waitForEvent('page'),
      github.getByRole('button', { name: '连接', exact: true }).click(),
    ])
    await expect(oauth.getByRole('heading', { name: '应用授权已完成' })).toBeVisible()
    expect(new URL(oauth.url()).pathname).toBe('/mcp-oauth/callback')
    await oauth.screenshot({ path: info.outputPath('managed-oauth-completed.png') })
    await oauth.close()

    const account = panel.getByRole('region', { name: '应用账号', exact: true })
      .getByRole('region', { name: 'GitHub', exact: true })
    await expect(account.getByText('已连接', { exact: true })).toBeVisible()
    await expect(account.getByRole('switch')).toHaveCount(0)
    await expect(account.getByRole('button', { name: '同步工具' })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('managed-connected.png') })
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await grantWrite(page, apps, 'GitHub', info.outputPath('managed-chat-grant.png'))

    const assistant = assistantBubble(page)
    const approval = page.getByRole('group', { name: '操作确认' })
    await sendChat(page, '读取 GitHub 仓库')
    await expect(assistant.last()).toHaveText(managedReadResult)
    await expect(approval).toHaveCount(0)
    expect(broker.executions).toHaveLength(1)
    const matchingReplies = assistant.filter({ hasText: managedWriteResult })
    const repliesBeforeWrite = await matchingReplies.count()
    await sendChat(page, '创建 GitHub 议题')
    await expect(approval).toContainText(managedWrite)
    await page.screenshot({ path: info.outputPath('managed-write-approval.png') })
    expect(broker.executions).toHaveLength(1)
    await resolveBrokerApproval(page, '允许执行')
    await expect(matchingReplies).toHaveCount(repliesBeforeWrite + 1)
    await expect(assistant.last()).toHaveText(managedWriteResult)
    expect(broker.executions).toMatchObject([{ slug: managedRead }, { slug: managedWrite }])

    await navigate(page, '应用')
    await account.getByRole('button', { name: /GitHub/u }).click()
    await account.getByRole('button', { name: '断开连接' }).click()
    await expect(account.getByText('需重连')).toBeVisible()
    await expect(account.getByRole('switch')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('managed-disconnected.png') })
    expect(broker.accounts.size).toBe(0)
    expect(broker.calls.filter(({ path }) => path === '/v1/installations')).toHaveLength(1)
    expect(writes).toEqual([])
  })
})

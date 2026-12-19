import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { memoryStateSchema, primaryBootstrapSchema, taskThreadSchema } from '@hachimi/protocol'
import { interceptSessionSocket } from './fixtures/interrupt-session.ts'
import { acceptConsent, navigate, openDot, pairInSettings, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const appVersion = (JSON.parse(
  readFileSync(fileURLToPath(new URL('../../desktop/src-tauri/tauri.conf.json', import.meta.url)), 'utf8'),
) as { version: string }).version

const pane = (page: Page) => page.getByRole('region', { name: '子会话', exact: true })
const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '通用', exact: true })
const draftBox = (scope: Page | Locator) => scope.getByRole('textbox', { name: '任务', exact: true })

async function openCloudDesktop(page: Page, locale: 'zh-CN' | 'en', mobile: boolean) {
  const desktopLabel = locale === 'en' ? 'Cloud Desktop' : '云电脑'
  if (!mobile) {
    await page.getByRole('button', { name: desktopLabel, exact: true }).click()
    return
  }
  const identityPrefix = locale === 'en' ? /^Hachimi, Settings & Management/u : /^Hachimi，设置与管理/u
  await page.getByRole('button', { name: identityPrefix }).click()
  const dialog = page.getByRole('dialog', { name: locale === 'en' ? 'General' : '通用', exact: true })
  await dialog.getByRole('button', { name: locale === 'en' ? 'Open Cloud Desktop' : '打开云电脑', exact: true }).click()
}

test('跨标签页数据同意与同源配对状态实时同步 (A01 + Fix 1)', async ({ page, context, gateway }) => {
  const tabA = page
  const tabB = await context.newPage()
  const gatewayOrigin = new URL(gateway.url).origin
  const gatewayRequests: string[] = []
  let wsAttempts = 0

  for (const tab of [tabA, tabB]) {
    tab.on('request', (request) => {
      let requestOrigin: string | undefined
      try { requestOrigin = new URL(request.url()).origin } catch { requestOrigin = undefined }
      if (requestOrigin === gatewayOrigin) gatewayRequests.push(request.url())
    })
    tab.on('websocket', () => { wsAttempts += 1 })
  }

  try {
    await Promise.all([tabA.goto('/'), tabB.goto('/')])
    await expect(tabA.getByRole('heading', { name: '数据共享与隐私说明', exact: true })).toBeVisible()
    await expect(tabB.getByRole('heading', { name: '数据共享与隐私说明', exact: true })).toBeVisible()
    expect(gatewayRequests).toEqual([])
    expect(wsAttempts).toBe(0)

    // Accept consent on Tab A -> Tab B unlocks automatically without reload
    await acceptConsent(tabA)
    await expect(tabA.getByRole('button', { name: '配对连接', exact: true })).toBeVisible()
    await expect(tabB.getByRole('button', { name: '配对连接', exact: true })).toBeVisible()
    await expect(tabB.getByRole('button', { name: '同意并继续', exact: true })).toHaveCount(0)

    // Pair Tab B -> Tab A automatically connects without reload
    const { pairing } = await gateway.createPairing({ label: 'Cross Tab E2E', role: 'owner' })
    await tabB.getByRole('button', { name: '配对连接', exact: true }).click()
    await pairInSettings(tabB, pairing)
    await settingsDialog(tabB).getByRole('button', { name: '关闭', exact: true }).click()
    await waitForConnected(tabA)

    // Unpair on Tab A -> Tab B immediately disconnects without reload
    await navigate(tabA, '通用')
    const dialogA = settingsDialog(tabA)
    await dialogA.getByRole('button', { name: '取消配对', exact: true }).click()
    await dialogA.getByRole('button', { name: '确认取消配对', exact: true }).click()
    await expect(tabB.getByRole('button', { name: 'Hachimi，设置与管理，未配置', exact: true })).toBeVisible()
    await expect(tabB.getByRole('button', { name: '配对连接', exact: true })).toBeVisible()

    // Withdraw consent on Tab A -> Tab B returns to consent gate immediately without reload
    await dialogA.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '关于', exact: true }).click()
    await tabA.getByRole('dialog', { name: '关于', exact: true }).getByRole('button', { name: '撤回数据共享同意', exact: true }).click()
    await expect(tabA.getByRole('heading', { name: '数据共享与隐私说明', exact: true })).toBeVisible()
    await expect(tabB.getByRole('heading', { name: '数据共享与隐私说明', exact: true })).toBeVisible()
  } finally {
    await tabB.close()
  }
})

test('多次配对码耗尽、单设备撤销、非主设备语音权限与双语 OAuth 回调页 (B02 + B03 + B06)', async ({ page, browser, context, gateway }, info) => {
  const ownerInvite = await gateway.createPairing({ label: 'Owner E2E', role: 'owner' })
  const multiInvite = await gateway.createPairing({ label: 'Multi E2E', role: 'device', ttlSeconds: 600, maxUses: 2 })

  await page.goto('/')
  await acceptConsent(page)
  await page.getByRole('button', { name: '配对连接', exact: true }).click()
  await pairInSettings(page, ownerInvite.pairing)
  await settingsDialog(page).getByRole('button', { name: '关闭', exact: true }).click()

  const device1Context = await browser.newContext({ baseURL: info.project.use.baseURL })
  const device2Context = await browser.newContext({ baseURL: info.project.use.baseURL })
  const device3Context = await browser.newContext({ baseURL: info.project.use.baseURL })

  try {
    const device1Page = await device1Context.newPage()
    const device2Page = await device2Context.newPage()
    const device3Page = await device3Context.newPage()

    // Device 1 (1/2) pairs and checks non-owner voice restriction
    await device1Page.goto('/')
    await acceptConsent(device1Page)
    await device1Page.getByRole('button', { name: '配对连接', exact: true }).click()
    await settingsDialog(device1Page).getByRole('textbox', { name: '设备名称' }).fill('Device One')
    await pairInSettings(device1Page, multiInvite.pairing)
    await expect(settingsDialog(device1Page).getByText('当前为普通配对设备，语音引擎与自定义密钥仅主设备可管理。', { exact: true })).toBeVisible()

    // Device 2 (2/2) pairs
    await device2Page.goto('/')
    await acceptConsent(device2Page)
    await device2Page.getByRole('button', { name: '配对连接', exact: true }).click()
    await settingsDialog(device2Page).getByRole('textbox', { name: '设备名称' }).fill('Device Two')
    await pairInSettings(device2Page, multiInvite.pairing)
    await settingsDialog(device2Page).getByRole('button', { name: '关闭', exact: true }).click()

    // 3rd redemption fails with HTTP 400 invalid_pairing
    await device3Page.goto('/')
    await acceptConsent(device3Page)
    await device3Page.getByRole('button', { name: '配对连接', exact: true }).click()
    const settings3 = settingsDialog(device3Page)
    const fallback3 = settings3.getByRole('button', { name: '使用配对码' })
    if (await fallback3.isVisible()) await fallback3.click()
    await settings3.getByRole('textbox', { name: '配对码', exact: true }).fill(multiInvite.pairing)
    const [exhaustedResponse] = await Promise.all([
      device3Page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/pairing/redeem' && response.request().method() === 'POST'),
      settings3.getByRole('button', { name: '确认配对' }).click(),
    ])
    expect(exhaustedResponse.status()).toBe(400)
    expect(await exhaustedResponse.json()).toEqual({ error: 'invalid_pairing' })
    await expect(settings3.getByRole('alert')).toContainText('配对码无效、已使用或已过期，请重新生成')

    // Owner revokes Device One; Device One transitions to authRevoked while Device Two stays connected
    await navigate(page, '通用')
    const devicesRegion = settingsDialog(page).getByRole('region', { name: '已配对设备' })
    const device1Row = devicesRegion.getByRole('listitem').filter({ hasText: 'Device One' })
    await expect(device1Row).toBeVisible()
    await device1Row.getByRole('button', { name: '撤销 Device One', exact: true }).click()
    await device1Row.getByRole('button', { name: '确认撤销', exact: true }).click()
    await expect(device1Row).toHaveCount(0)
    await expect(devicesRegion.getByRole('listitem').filter({ hasText: 'Device Two' })).toBeVisible()

    await expect(settingsDialog(device1Page).getByRole('alert')).toHaveText('设备授权已失效，请重新配对')
    await waitForConnected(device2Page)
  } finally {
    await Promise.all([device1Context.close(), device2Context.close(), device3Context.close()])
  }

  // Bilingual OAuth callback error page + strict security headers + zero CSP errors in browser
  const callbackUrl = `${gateway.url}/mcp-oauth/callback?state=invalid-e2e&code=test`
  const [zhRes, enRes] = await Promise.all([
    fetch(callbackUrl, { headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' } }),
    fetch(callbackUrl, { headers: { 'Accept-Language': 'en-US,en;q=0.9' } }),
  ])
  expect(zhRes.status).toBe(400)
  expect(zhRes.headers.get('cache-control')).toBe('no-store')
  expect(zhRes.headers.get('referrer-policy')).toBe('no-referrer')
  expect(await zhRes.text()).toContain('<title>应用授权无效或已过期</title>')

  expect(enRes.status).toBe(400)
  expect(enRes.headers.get('cache-control')).toBe('no-store')
  expect(enRes.headers.get('referrer-policy')).toBe('no-referrer')
  expect(await enRes.text()).toContain('<title>App Authorization Invalid or Expired</title>')

  const callbackPage = await context.newPage()
  const cspOrPageErrors: string[] = []
  callbackPage.on('pageerror', (err) => cspOrPageErrors.push(err.message))
  callbackPage.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('status of 400')) {
      cspOrPageErrors.push(msg.text())
    }
  })
  try {
    await callbackPage.goto(callbackUrl)
    await expect(callbackPage.getByRole('heading', { name: '应用授权无效或已过期', exact: true })).toBeVisible()
    expect(cspOrPageErrors).toEqual([])
  } finally {
    await callbackPage.close()
  }
})

test.describe('子会话在场状态', () => {
  test.use({ scenario: 'dynamic', workerSlots: 2 })

  test('前台子会话在结束时短暂断线，重连后不补发主会话汇报，其他子会话照常汇报', async ({ page, gateway }) => {
    const tag = crypto.randomUUID()
    const observed = '当前子会话 ' + tag
    const background = '其他子会话 ' + tag
    const chunk = (text: string) => ({
      type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    })
    await gateway.writeScenario({ steps: [], variants: [
      { channel: 'worker', startsWith: observed, steps: [{ type: 'gate', name: 'before-result' }, chunk('前台结果 ' + tag)] },
      { channel: 'worker', startsWith: background, steps: [chunk('后台结果 ' + tag)] },
    ] })
    const interrupt = await interceptSessionSocket(page)
    await openDot(page, gateway)
    const create = async (title: string) => {
      const response = await gateway.request('task-threads', {
        method: 'POST', body: { localId: crypto.randomUUID(), text: title, title },
      })
      return taskThreadSchema.parse((await response.json()).taskThread)
    }
    const thread = await create(observed)
    await gateway.waitForGate('before-result', 15_000)
    await page.getByRole('button', { name: '打开子会话 ' + thread.title }).click()
    await expect(pane(page)).toBeVisible()
    await expect(pane(page).getByRole('list', { name: '消息' })).toContainText(observed)
    const reconnect = await interrupt()
    await gateway.release('before-result')
    await expect.poll(async () => {
      const result = await gateway.request('task-threads/' + thread.sessionId + '/bootstrap?taskThreadsV7=1')
      return taskThreadSchema.parse((await result.json()).taskThread).status
    }).toBe('completed')
    const other = await create(background)
    const reports = async () => {
      const result = await gateway.request('primary/bootstrap?taskThreadsV7=1')
      const { tailMessages } = primaryBootstrapSchema.parse(await result.json())
      return tailMessages.flatMap((m) => m.threadCheckin ? [m.threadCheckin.threadSessionId] : [])
    }
    await expect.poll(reports, { timeout: 15_000 }).toContain(other.sessionId)
    await reconnect()
    await expect(pane(page)).toContainText('前台结果 ' + tag, { timeout: 15_000 })
    await pane(page).getByRole('button', { name: '返回主对话', exact: true }).click()
    await expect(page.locator('button.thread-checkin-source')).toHaveCount(1)
    expect(await reports()).toEqual([other.sessionId])
  })
})

test.describe('子会话闭环与整站中英/云电脑/跨面板验证', () => {
  test.use({ scenario: 'dynamic', workerSlots: 2, desktopEnabled: true, vaultEnabled: true })

  test('子会话完整闭环：切模型保留/锁定思考档位、/compact 两次 Enter 无换行、运行中斜杠提示与移动 390×844 零溢出 (A03 + A04 + A06 + Fix 2)', async ({ page, gateway }) => {
    test.slow()
    const reportCode = '周报-' + crypto.randomUUID()
    await gateway.writeScenario({
      steps: [],
      variants: [
        { contains: reportCode, channel: 'memory_triage', steps: [{ type: 'memory_reply', decision: 'distill' }] },
        { contains: reportCode, channel: 'memory_extract', steps: [{ type: 'memory_reply', operations: [
          { op: 'add', bucket: 'user', category: 'preference', factKey: 'report_title', content: reportCode },
        ] }] },
        {
          startsWith: '主线种子消息',
          channel: 'worker',
          steps: [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '主线已就绪' } } }],
        },
        {
          contains: '执行子会话任务',
          channel: 'worker',
          steps: [
            { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在检查项目结构。' } } },
            {
              type: 'subagent_call',
              name: 'invoke_subagent',
              arguments: { TypeName: 'research', Model: 'flash', Workspace: 'inherit', Prompt: 'Inspect workspace read-only' },
              expectAllowed: true,
            },
            { type: 'gate', name: 'sub-running' },
            { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '子会话执行完成' } } },
          ],
        },
        {
          contains: '追加补充条件',
          channel: 'worker',
          steps: [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已按追加条件完成' } } }],
        },
        {
          contains: '压缩后继续',
          channel: 'worker',
          steps: [
            { type: 'assert_blocks', image: 0, embeddedText: 0, wireIncludes: ['[user ', '/3584B (', '[memory ', '/7168B (', '] ' + reportCode] },
            { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '压缩后已继续' } } },
          ],
        },
        {
          startsWith: '1',
          channel: 'worker',
          steps: [
            {
              type: 'assert_blocks',
              image: 0,
              embeddedText: 0,
              wireIncludes: ['\n\n<authenticated_origin_user_request>\n1\n</authenticated_origin_user_request>'],
            },
            {
              type: 'subagent_call',
              name: 'invoke_subagent',
              arguments: { TypeName: 'self', Model: 'flash', Workspace: 'inherit', Prompt: 'Run bounded silent work' },
              expectAllowed: true,
            },
            { type: 'gate', name: 'subagent-silent-wait' },
            { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '热恢复编号1已确认' } } },
          ],
        },
      ],
    })

    await openDot(page, gateway)
    const primary = page.getByRole('main')
    await draftBox(primary).fill('主线种子消息')
    await primary.getByRole('button', { name: '发送', exact: true }).click()
    const seedMessage = primary
      .locator('li[data-message-id] article.thread-message[data-variant="assistant"]')
      .filter({ has: page.getByText('主线已就绪', { exact: true }) })
    await expect(seedMessage).toBeVisible({ timeout: 15_000 })

    // Fork into subsession
    const bubble = seedMessage.locator('.thread-bubble[tabindex="0"]')
    await expect(bubble).toBeVisible({ timeout: 15_000 })
    await bubble.focus()
    await expect(bubble).toBeFocused()
    await expect(seedMessage.locator('.message-actions')).toHaveCSS('pointer-events', 'auto')
    await seedMessage.getByRole('button', { name: '转入子会话' }).click()
    const active = pane(page)
    await expect(active).toBeVisible()

    const createPromise = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/task-threads' && r.request().method() === 'POST')
    await active.getByRole('button', { name: '直接开始对话', exact: true }).click()
    const createRes = await createPromise
    expect(createRes.status()).toBe(200)
    const thread = taskThreadSchema.parse((await createRes.json()).taskThread)
    await expect(active.getByText('已完成', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(active.getByRole('button', { name: '发送', exact: true })).toBeVisible({ timeout: 15_000 })

    // Switch thought level & models: preserve thought level across compatible model, update/lock on restricted model
    const modelButton = active.getByRole('button', { name: '模型', exact: true })
    const thoughtButton = active.getByRole('button', { name: '思考档位', exact: true })
    await expect(thoughtButton).toBeEnabled({ timeout: 15_000 })

    const selectConfig = async (button: Locator, optionLabel: string, expectedBody: object) => {
      const patchPromise = page.waitForResponse((r) =>
        new URL(r.url()).pathname === `/api/task-threads/${thread.sessionId}/config` && r.request().method() === 'PATCH')
      await button.click()
      await active.getByRole('option', { name: optionLabel, exact: true }).click()
      const patchRes = await patchPromise
      expect(patchRes.status()).toBe(200)
      expect(patchRes.request().postDataJSON()).toEqual(expectedBody)
      await expect(button).toHaveAccessibleDescription(optionLabel)
    }

    await selectConfig(thoughtButton, 'high', { thoughtLevel: 'high' })
    await expect(modelButton).toHaveAccessibleDescription('gemini-4-hydrogen')
    await selectConfig(modelButton, 'gemini-3.8-flash', { model: 'gemini-3.8-flash', routingMode: 'pinned' })
    await expect(thoughtButton).toHaveAccessibleDescription('high')
    await selectConfig(modelButton, 'claude-sonnet-4-6', { model: 'claude-sonnet-4-6', routingMode: 'pinned' })
    await expect(thoughtButton).toHaveCount(0)

    // Send a gated turn and verify running-turn slash menu hint
    await draftBox(active).fill('执行子会话任务')
    await active.getByRole('button', { name: '发送', exact: true }).click()
    await gateway.waitForGate('sub-running', 15_000)

    const subTextarea = draftBox(active)
    await expect(active.locator('.task-live-stream [data-step="true"]').getByText('正在检查项目结构。', { exact: true })).toBeVisible()
    await expect(active.locator('.task-live-stream .task-live-activity[data-state="working"]')).toBeVisible()
    await expect(active.locator('.task-live-stream .task-live-activity [data-pixel="working"]')).toBeVisible()
    await expect(active.locator('.task-live-stream .thread-quote')).toHaveCount(0)
    await subTextarea.click()
    await subTextarea.fill('/')
    const runningCompactBtn = active.getByRole('button', { name: /\/compact/u })
    await expect(runningCompactBtn).toBeVisible()
    await expect(runningCompactBtn).toBeDisabled()
    await expect(runningCompactBtn).toContainText('当前任务执行完成后可用')
    await subTextarea.fill('')

    await gateway.release('sub-running')
    const messageList = active.getByRole('list', { name: '消息' })
    await expect(messageList.getByText('子会话执行完成', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(active.locator('details')).toHaveCount(0)
    await expect(messageList.locator('.task-message-flow [data-step="true"]').getByText('正在检查项目结构。', { exact: true })).toBeVisible()
    await expect(active.locator('.task-live-activity')).toHaveCount(0)
    await expect(active.getByRole('button', { name: '发送', exact: true })).toBeVisible({ timeout: 15_000 })

    // Interrupt-and-append after research subagent: start another research-gated turn, append mid-flight, release gate -> clean successor
    await subTextarea.fill('执行子会话任务-追加测试')
    await active.getByRole('button', { name: '发送', exact: true }).click()
    await gateway.waitForGate('sub-running', 15_000)
    await subTextarea.fill('追加补充条件')
    const [appendRes] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === `/api/task-threads/${thread.sessionId}/messages` && r.request().method() === 'POST'),
      active.getByRole('button', { name: '发送', exact: true }).click(),
    ])
    expect(appendRes.status()).toBe(200)
    expect(appendRes.request().postDataJSON()).toMatchObject({ interrupt: true, text: '追加补充条件' })
    await gateway.release('sub-running')
    await expect(active.getByRole('list', { name: '消息' }).getByText('已按追加条件完成', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(active.getByText(/操作结果待核对/u)).toHaveCount(0)
    await page.reload()
    await waitForConnected(page)
    await page.getByRole('button', { name: /打开子会话|查看子会话/u }).last().click()
    await expect(pane(page).getByRole('list', { name: '消息' }).getByText('已按追加条件完成', { exact: true })).toBeVisible({ timeout: 15_000 })
    const activeAfterReload = pane(page)
    const subTextareaAfterReload = draftBox(activeAfterReload)

    // Test '/' menu above composer + two-Enter /compact submission with zero newline
    let compactPostCount = 0
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === `/api/task-threads/${thread.sessionId}/compact` && req.method() === 'POST') {
        compactPostCount += 1
      }
    })

    const peer = await page.context().newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    const back = pane(peer).getByRole('button', { name: '返回主对话', exact: true })
    if (await back.isVisible()) await back.click()
    await draftBox(peer.getByRole('main')).fill(reportCode + ' 是我固定使用的周报标题。')
    await peer.getByRole('main').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(async () => {
      await gateway.request('memory/consolidate', { method: 'POST' })
      const state = memoryStateSchema.parse(await (await gateway.request('memory?format=items&memoryV2=1')).json())
      return state.items.find(item => item.content === reportCode)?.handle
    }, { timeout: 30_000 }).toMatch(/^u[1-9][0-9]*$/u)
    await peer.close()
    await subTextareaAfterReload.click()
    await subTextareaAfterReload.fill('/')
    const compactMenu = activeAfterReload.getByRole('group', { name: '子会话命令' })
    await expect(compactMenu).toBeVisible()
    await expect(activeAfterReload.getByRole('button', { name: /整理并压缩上下文/u })).toBeEnabled()
    const [menuBox, inputBox] = await Promise.all([compactMenu.boundingBox(), subTextareaAfterReload.boundingBox()])
    expect(menuBox).not.toBeNull()
    expect(inputBox).not.toBeNull()
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(inputBox!.y + 4)

    // First Enter completes '/compact ' without newline or POST
    await subTextareaAfterReload.press('Enter')
    await expect(subTextareaAfterReload).toHaveValue('/compact ')
    await expect(compactMenu).toHaveCount(0)
    expect(compactPostCount).toBe(0)

    // Second Enter submits POST .../compact
    const [compactResponse] = await Promise.all([
      page.waitForResponse((r) =>
        new URL(r.url()).pathname === `/api/task-threads/${thread.sessionId}/compact` && r.request().method() === 'POST'),
      subTextareaAfterReload.press('Enter'),
    ])
    expect(compactResponse.status()).toBe(200)
    expect(compactPostCount).toBe(1)
    await expect(subTextareaAfterReload).toHaveValue('')
    await expect(activeAfterReload.getByText('正在压缩上下文…')).toHaveCount(0)

    // Post-compact follow-up message
    await subTextareaAfterReload.fill('压缩后继续')
    await activeAfterReload.getByRole('button', { name: '发送', exact: true }).click()
    await expect(activeAfterReload.getByRole('list', { name: '消息' }).getByText('压缩后已继续', { exact: true })).toBeVisible({ timeout: 15_000 })

    // Hot-resume follow-up sending bare "1" + subagent silent-wait survival
    await subTextareaAfterReload.fill('1')
    await activeAfterReload.getByRole('button', { name: '发送', exact: true }).click()
    await gateway.waitForGate('subagent-silent-wait', 15_000)
    await expect(activeAfterReload.getByText('运行中', { exact: true })).toBeVisible()
    await gateway.release('subagent-silent-wait')
    await expect(activeAfterReload.getByRole('list', { name: '消息' }).getByText('热恢复编号1已确认', { exact: true })).toBeVisible({ timeout: 15_000 })

    // Resize to 390x844, verify zero overflow, and navigate back to main chat cleanly
    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await expect.poll(() => activeAfterReload.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await activeAfterReload.getByRole('button', { name: '返回主对话', exact: true }).click()
    await expect(pane(page)).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })

  test('整站中英切换、云电脑/内置浏览器无原生窗口与移动 390×844 跨面板草稿保持 (A07 + B03 + B04)', async ({ page, gateway }, info) => {
    await openDot(page, gateway)

    const primaryDraft = '跨面板草稿保持_draft_42'
    const primaryComposer = draftBox(page.getByRole('main'))
    await primaryComposer.fill(primaryDraft)
    await expect(primaryComposer).toHaveValue(primaryDraft)

    // Open Cloud Desktop in zh-CN -> verify no '原生窗口' -> close -> draft preserved
    await openCloudDesktop(page, 'zh-CN', Boolean(info.project.use.isMobile))
    const cloudZh = page.getByRole('dialog', { name: '云电脑' })
    await expect(cloudZh).toBeVisible()
    await expect(cloudZh).not.toContainText('原生窗口')
    await cloudZh.getByRole('button', { name: '关闭' }).click()
    await expect(cloudZh).toHaveCount(0)
    await expect(primaryComposer).toHaveValue(primaryDraft)

    // Switch language 简体中文 -> English and verify General, Vault, Memory, About
    await navigate(page, '通用')
    await settingsDialog(page).getByRole('combobox', { name: '语言', exact: true }).selectOption('en')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')

    const enNav = page.getByRole('navigation', { name: 'Settings categories', exact: true })
    for (const tab of ['General', 'Account', 'Automation', 'Apps', 'Vault', 'Memory', 'About']) {
      await expect(enNav.getByRole('button', { name: tab, exact: true })).toBeVisible()
    }

    // Vault metadata-only CRUD in English
    await enNav.getByRole('button', { name: 'Vault', exact: true }).click()
    const vaultDialog = page.getByRole('dialog', { name: 'Vault', exact: true })
    await expect(vaultDialog.getByText('Write-only storage · Plaintext & OTP never exposed', { exact: true })).toBeVisible()
    const secretPassword = 'e2e-vault-password-only'
    await vaultDialog.getByLabel('Credential label').fill('Metadata Check')
    await vaultDialog.getByLabel('Username').fill('demo-user')
    await vaultDialog.getByLabel('Login password', { exact: true }).fill(secretPassword)
    await vaultDialog.getByRole('button', { name: 'Save Login Credential', exact: true }).click()
    const loginCard = vaultDialog.getByRole('region', { name: 'Metadata Check', exact: true })
    await expect(loginCard).toBeVisible()
    await expect(vaultDialog.getByLabel('Login password', { exact: true })).toHaveValue('')
    expect(await vaultDialog.innerHTML()).not.toContain(secretPassword)
    await loginCard.getByRole('button', { name: 'Delete Credential', exact: true }).click()
    await loginCard.getByRole('button', { name: 'Confirm Delete', exact: true }).click()
    await expect(loginCard).toHaveCount(0)

    // Memory & About in English
    await enNav.getByRole('button', { name: 'Memory', exact: true }).click()
    const memoryDialog = page.getByRole('dialog', { name: 'Memory', exact: true })
    await expect(memoryDialog.getByRole('progressbar', { name: 'Preferences & style' })).toBeVisible()
    await expect(memoryDialog.getByRole('button', { name: 'Long-term notes' })).toBeVisible()
    await expect(memoryDialog.getByRole('button', { name: 'Consolidate now' })).toBeEnabled()
    await expect(memoryDialog.getByText('No memories yet', { exact: true })).toBeVisible()

    await enNav.getByRole('button', { name: 'About', exact: true }).click()
    const aboutDialog = page.getByRole('dialog', { name: 'About', exact: true })
    await expect(aboutDialog.getByText('Version v' + appVersion, { exact: true })).toBeVisible()
    await expect(aboutDialog.getByRole('button', { name: 'Withdraw Data Consent', exact: true })).toBeVisible()
    await aboutDialog.getByRole('button', { name: 'Close', exact: true }).click()

    // Primary draft preserved across Settings & Language switches
    const enComposer = page.getByRole('main').getByRole('textbox', { name: 'Message', exact: true })
    await expect(enComposer).toHaveValue(primaryDraft)

    // Mobile 390x844: open Cloud Desktop, verify zero Native Window + zero horizontal overflow, close, draft preserved
    await page.setViewportSize({ width: 390, height: 844 })
    await openCloudDesktop(page, 'en', true)
    const cloudEn = page.getByRole('dialog', { name: 'Cloud Desktop' })
    await expect(cloudEn).toBeVisible()
    await expect(cloudEn).not.toContainText('Native Window')
    await expect(cloudEn).not.toContainText('原生窗口')
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await cloudEn.getByRole('button', { name: 'Close' }).click()
    await expect(cloudEn).toHaveCount(0)
    await expect(enComposer).toHaveValue(primaryDraft)

    // Reload -> English persists
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.getByRole('button', { name: 'Hachimi, Settings & Management, Connected', exact: true })).toBeVisible()

    // Switch back to 简体中文 and reload -> zh-CN persists
    await page.getByRole('button', { name: 'Hachimi, Settings & Management, Connected', exact: true }).click()
    await page.getByRole('dialog', { name: 'General', exact: true }).getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-CN')
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await waitForConnected(page)
  })
})

test.describe('Memory V2 跨会话记忆', () => {
  test.use({ scenario: 'dynamic', routerEnabled: true })

  test('子会话主动写入、热 Router 增量、跨会话 Dream、链头遗忘与 SelfForget', async ({ page, context, gateway }) => {
    test.slow()
    const tag = crypto.randomUUID()
    const first = '里程碑 A-' + tag
    const head = '里程碑 B-' + tag
    const style = '报告标题-' + tag
    const seed = '记录首个里程碑 ' + first
    const write = '记住报告标题 ' + style
    const recall = '读取报告标题并更新里程碑'
    const forget = '忘掉报告标题'
    const chunk = (text: string) => ({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
    const tool = (server: string, args: object) => ({ type: 'mcp_call', lazy: true, name: 'memory', server, arguments: args, expectPrefix: '{"ok":true' })
    await gateway.writeScenario({ usage: true, steps: [], variants: [
      { channel: 'router', startsWith: seed, steps: [
        tool('hachimi_coord', { action: 'add', target: 'memory', content: first }), chunk('里程碑已记下'),
      ] },
      { channel: 'worker', startsWith: write, steps: [
        tool('hachimi_memory', { action: 'add', target: 'user', content: style }), chunk('标题已记下'),
      ] },
      { channel: 'router', startsWith: recall, steps: [
        { type: 'assert_blocks', image: 0, embeddedText: 0, wireIncludes: ['<memory_update>', '+ [u1] ' + style] },
        tool('hachimi_coord', { action: 'replace', target: 'memory', oldText: first, content: head }), chunk(style),
      ] },
      { channel: 'memory_dream', steps: [{
        type: 'memory_reply',
        contains: [write],
        excludes: [head],
        operations: [
          { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: first },
          { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: head },
        ],
      }] },
      { channel: 'router', startsWith: forget, steps: [
        tool('hachimi_coord', { action: 'remove', target: 'user', oldText: style, privacy: true }), chunk('标题已忘掉'),
      ] },
    ] })
    await openDot(page, gateway)
    const main = page.getByRole('main')
    const send = async (scope: Locator, text: string) => {
      await draftBox(scope).fill(text)
      await scope.getByRole('button', { name: '发送', exact: true }).click()
    }
    await send(main, seed)
    const reply = main.getByText('里程碑已记下')
    await expect(reply).toBeVisible({ timeout: 15_000 })
    const peer = await context.newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    const source = main.locator('article[data-variant="assistant"]').filter({ hasText: '里程碑已记下' })
    await source.locator('.thread-bubble').focus()
    await source.getByRole('button', { name: '转入子会话' }).click()
    await send(pane(page), write)
    await expect(pane(page).getByText('标题已记下')).toBeVisible({ timeout: 15_000 })
    const primary = peer.getByRole('main')
    await send(primary, recall)
    await expect(primary.getByText(style)).toBeVisible({ timeout: 15_000 })
    await navigate(peer, '记忆')
    const dialog = peer.getByRole('dialog', { name: '记忆', exact: true })
    await dialog.getByRole('button', { name: '偏好与风格', exact: true }).click()
    await expect(dialog.getByText(style, { exact: true })).toBeVisible()
    await expect(dialog.getByText(head, { exact: true })).toHaveCount(0)
    await dialog.getByRole('button', { name: '长期笔记', exact: true }).click()
    const note = dialog.getByRole('listitem').filter({ hasText: head })
    await note.getByRole('button', { name: '忘掉' }).click()
    const [response] = await Promise.all([
      peer.waitForResponse(r => new URL(r.url()).pathname === '/api/memory/consolidate' && r.request().method() === 'POST'),
      dialog.getByRole('button', { name: '立即整理' }).click(),
    ])
    expect(response.ok()).toBe(true)
    expect((await response.json()).result.dream).toBe(0)
    await expect(dialog.getByText('暂无记忆', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await send(primary, forget)
    await expect(primary.getByText('标题已忘掉')).toBeVisible({ timeout: 15_000 })
    await navigate(peer, '记忆')
    await expect(dialog.getByText('暂无记忆', { exact: true })).toBeVisible()
    await peer.close()
  })
})

test.describe('Rich Reply 富媒体回复验收', () => {
  test.use({ scenario: 'dynamic' })

  test('内联密封图片、沙箱交互组件（顶栏与全屏）、选择卡片持久化与 KaTeX 表格公式闭环', async ({ page, gateway }) => {
    const svgIcon = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60"><rect width="120" height="60" rx="8" fill="#3b82f6"/></svg>'
    const widgetHtml = [
      '<!doctype html><html><head><meta charset="utf-8"><title>快速估算</title></head><body>',
      '<div style="padding:12px;"><span id="est">10</span> <button id="inc" type="button">+1</button></div>',
      '<script>document.getElementById("inc").addEventListener("click", () => { document.getElementById("est").textContent = "11"; });</script>',
      '</body></html>',
    ].join('')
    const richMarkdownIntro = [
      '以下是富媒体验收结果：',
      '',
      '$$\\delta_t = r_t + \\gamma V_\\phi(s_{t+1}) - V_\\phi(s_t)$$',
      '',
      '| 维度 | 策略公式 | 备注 |',
      '| :--- | :--- | :--- |',
      '| 核心思路 | 直接学策略 $\\pi_\\theta(a|s)$<br>单步更新 | 预算 $100 |',
      '',
      '',
    ].join('\n')

    await gateway.writeScenario({
      steps: [],
      variants: [
        {
          channel: 'worker',
          contains: '验收富媒体能力',
          steps: [
            { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: richMarkdownIntro } } },
            { type: 'report', name: 'preview.svg', content: svgIcon, embed: 'image', label: '验收图' },
            { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n' } } },
            { type: 'report', name: 'est.html', content: widgetHtml, embed: 'agent-embed', label: '快速估算' },
            {
              type: 'show_card',
              card: {
                title: '验收结论确认',
                choice: {
                  mode: 'single',
                  options: [
                    { id: 'pass', label: '通过验收', recommended: true },
                    { id: 'hold', label: '暂缓发布' },
                  ],
                },
              },
            },
          ],
        },
        {
          channel: 'worker',
          contains: '验收结论确认',
          steps: [{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已记录验收通过。' } } }],
        },
      ],
    })

    await openDot(page, gateway)
    const primary = page.getByRole('main')
    await draftBox(primary).fill('验收富媒体能力')
    await primary.getByRole('button', { name: '发送', exact: true }).click()

    const bubble = primary.locator('article[data-variant="assistant"]').last()

    // 1. KaTeX display formula + GFM table <br> & unescaped pipe math ($\pi_\theta(a|s)$) + literal currency
    await expect(bubble.locator('.katex-display')).toHaveCount(1, { timeout: 15_000 })
    const tableRow = bubble.locator('.dot-markdown-table-wrap tbody tr')
    await expect(tableRow).toHaveCount(1)
    const tableCells = tableRow.first().locator('td')
    await expect(tableCells).toHaveCount(3)
    await expect(tableCells.nth(1).locator('.katex')).toHaveCount(1)
    await expect(tableCells.nth(1).locator('br')).toHaveCount(1)
    const formulaCellVisible = await tableCells.nth(1).evaluate((el) => {
      const clone = el.cloneNode(true) as HTMLElement
      for (const m of clone.querySelectorAll('.katex-mathml')) m.remove()
      return clone.textContent ?? ''
    })
    expect(formulaCellVisible).toContain('直接学策略')
    expect(formulaCellVisible).toContain('π')
    expect(formulaCellVisible).toContain('∣')
    expect(formulaCellVisible).not.toContain('∥')
    expect(formulaCellVisible).not.toContain('$')
    expect(formulaCellVisible).not.toContain('<br')
    await expect(tableCells.nth(2)).toHaveText('预算 $100')
    await expect(tableCells.nth(2).locator('.katex')).toHaveCount(0)

    // 2. Inline sealed SVG image (not duplicated in attachment tiles)
    const img = bubble.locator('img.inline-image-img')
    await expect(img).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)
    await expect(bubble.locator('.thread-files .thread-file').filter({ hasText: 'preview.svg' })).toHaveCount(0)

    // 3. <agent-embed> sandboxed widget: non-overlapping top toolbar + inline interaction + fullscreen modal
    const inlineWidget = bubble.locator('.widget-frame--inline')
    const toolbar = inlineWidget.locator('.widget-frame-toolbar')
    const viewport = inlineWidget.locator('.widget-frame-viewport')
    const iframe = inlineWidget.locator('iframe.widget-frame-iframe')
    await expect(iframe).toBeVisible({ timeout: 15_000 })
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')
    await expect(toolbar.locator('.widget-frame-title')).toHaveText('快速估算')
    const toolbarPosition = await toolbar.evaluate((el) => getComputedStyle(el).position)
    expect(toolbarPosition).toBe('static')
    const [toolbarBox, viewportBox] = await Promise.all([toolbar.boundingBox(), viewport.boundingBox()])
    expect(toolbarBox && viewportBox && toolbarBox.y + toolbarBox.height <= viewportBox.y + 0.5).toBe(true)

    const frame = inlineWidget.frameLocator('iframe.widget-frame-iframe')
    await expect(frame.locator('#est')).toHaveText('10', { timeout: 15_000 })
    await frame.locator('#inc').click()
    await expect(frame.locator('#est')).toHaveText('11')

    await inlineWidget.getByRole('button', { name: '全屏查看', exact: true }).click()
    const modal = page.locator('dialog.widget-fullscreen-modal')
    await expect(modal).toBeVisible()
    expect(await modal.evaluate((el) => el.parentElement === document.body)).toBe(true)
    await expect(modal.locator('iframe.widget-frame-iframe')).toHaveAttribute('sandbox', 'allow-scripts')
    const modalFrame = modal.frameLocator('iframe.widget-frame-iframe')
    await expect(modalFrame.locator('#est')).toHaveText('10', { timeout: 15_000 })
    await modalFrame.locator('#inc').click()
    await expect(modalFrame.locator('#est')).toHaveText('11')
    await modal.getByRole('button', { name: '关闭全屏视图', exact: true }).click()
    await expect(modal).toHaveCount(0)

    // 4. show_card submission + reload persistence
    const card = primary.locator('section.choice-card[aria-label="验收结论确认"]')
    await expect(card).toBeVisible({ timeout: 15_000 })
    await expect(card).toHaveAttribute('data-status', 'open')
    const [respondRes] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === '/api/cards/respond' && r.request().method() === 'POST'),
      card.getByRole('button', { name: /通过验收/u }).click(),
    ])
    expect(respondRes.status()).toBe(200)
    await expect(card).toHaveAttribute('data-status', 'submitted', { timeout: 15_000 })
    await expect(primary.getByText('已记录验收通过。', { exact: true })).toBeVisible({ timeout: 15_000 })

    await page.reload()
    await waitForConnected(page)
    const reloadedCard = page.getByRole('main').locator('section.choice-card[aria-label="验收结论确认"]')
    await expect(reloadedCard).toBeVisible({ timeout: 15_000 })
    await expect(reloadedCard).toHaveAttribute('data-status', 'submitted')
    await expect(reloadedCard).toContainText('通过验收')
    await expect(page.getByRole('main').getByText('已记录验收通过。', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })
})

test.describe('通用等待', () => {
  test.use({ scenario: 'dynamic' })
  test('手动等待保留原会话，取消后清除入口且不触发汇报', async ({ page, gateway }) => {
    const tag = crypto.randomUUID()
    const message = '等待确认 ' + tag
    await gateway.writeScenario({ steps: [], variants: [
      { channel: 'worker', startsWith: tag, steps: [
        { type: 'mcp_call', lazy: true, server: 'hachimi_workbench', name: 'wait_for', arguments: { message }, expectPrefix: '{"waiting":true' },
        { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '请完成操作 ' + tag } } },
      ] },
    ] })
    await openDot(page, gateway)
    const response = await gateway.request('task-threads', {
      method: 'POST', body: { localId: crypto.randomUUID(), text: tag, title: tag },
    })
    const thread = taskThreadSchema.parse((await response.json()).taskThread)
    await page.getByRole('button', { name: '打开子会话 ' + thread.title }).click()
    await expect(pane(page).getByText(message, { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(pane(page).getByRole('button', { name: '继续', exact: true })).toBeVisible()
    const cancel = pane(page).getByRole('button', { name: '取消等待', exact: true })
    await cancel.click()
    await expect(cancel).toBeHidden()
    const responseAfter = await gateway.request('primary/waits')
    expect(await responseAfter.json()).toEqual({ waits: [] })
    const { tailMessages } = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap?taskThreadsV7=1')).json())
    expect(tailMessages.some(m => m.threadCheckin?.threadSessionId === thread.sessionId)).toBe(false)
  })
})

test.describe('子会话事项时间线（Level 8）', () => {
  test.use({ scenario: 'dynamic' })
  test('子会话双 Tab 实时记录决策节点、引用纠偏并经 /compact 保留', async ({ page, gateway }) => {
    const tag = crypto.randomUUID().slice(0, 8)
    await gateway.writeScenario({
      steps: [],
      variants: [
        {
          channel: 'worker',
          contains: '事项验收-' + tag,
          steps: [
            {
              type: 'record_thread_item',
              lazy: true,
              item: {
                kind: 'decision',
                title: '采用独立事项表-' + tag,
                detail: '选了独立追加表避免被 /compact 影响，放弃复用 messages 表。',
              },
            },
            {
              type: 'update',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '首轮已记录决策-' + tag } },
            },
          ],
        },
        {
          channel: 'worker',
          contains: '引用纠偏-' + tag,
          steps: [
            {
              type: 'assert_blocks',
              image: 0,
              embeddedText: 0,
              wireIncludes: ['采用独立事项表-' + tag, '引用纠偏-' + tag],
            },
            {
              type: 'update',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已按纠偏更新-' + tag } },
            },
          ],
        },
      ],
    })
    await openDot(page, gateway)
    const response = await gateway.request('task-threads?taskThreadsV8=1', {
      method: 'POST',
      body: { localId: crypto.randomUUID(), text: '事项验收-' + tag, title: '事项验收-' + tag },
    })
    const thread = taskThreadSchema.parse((await response.json()).taskThread)
    await page.getByRole('button', { name: '打开子会话 ' + thread.title }).click()
    const threadPane = pane(page)
    await expect(threadPane.getByText('首轮已记录决策-' + tag)).toBeVisible({ timeout: 15_000 })

    const itemsTab = threadPane.getByRole('tab', { name: /^事项/u })
    await expect(itemsTab).toContainText('1')
    await itemsTab.click()
    await expect(threadPane.locator('.task-item-card[data-item-kind="decision"]')).toContainText('采用独立事项表-' + tag)

    await threadPane.getByRole('button', { name: '引用事项 #1 进行纠偏' }).click()
    await expect(threadPane.locator('.composer-item-quote')).toContainText('采用独立事项表-' + tag)
    await draftBox(threadPane).fill('引用纠偏-' + tag)
    await threadPane.getByRole('button', { name: '发送', exact: true }).click()
    await expect(itemsTab).toHaveAttribute('aria-selected', 'true')
    await expect(threadPane.getByRole('tab', { name: /^聊天/u }).getByRole('img', { name: '有新的聊天回复' })).toBeVisible({ timeout: 15_000 })
    await threadPane.getByRole('tab', { name: /^聊天/u }).click()
    await expect(threadPane.locator('.thread-item-quote')).toContainText('采用独立事项表-' + tag)
    await expect(threadPane.getByText('已按纠偏更新-' + tag)).toBeVisible({ timeout: 15_000 })

    await draftBox(threadPane).fill('/compact')
    await threadPane.getByRole('button', { name: '发送', exact: true }).click()
    await expect(threadPane.getByText(/已完成上下文压缩|当前会话缓存已重置/u)).toBeVisible({ timeout: 15_000 })
    await itemsTab.click()
    await expect(threadPane.locator('.task-item-card[data-item-kind="decision"]')).toContainText('采用独立事项表-' + tag)
  })
})

test.describe('开发命令', () => {
  test.use({ scenario: 'dynamic' })
  // This isolated gateway has no authorized personal HOME. A tools request must fail without replay.
  for (const environment of ['development', 'clean', 'tools']) test(
    environment === 'tools' ? '未授权个人目录时子会话不会改用其他环境执行' : '子会话通过干净环境读取实际构建输出 ' + environment,
    async ({ page, gateway }) => {
      test.skip(process.platform !== 'darwin', '本机开发执行器使用 macOS Seatbelt，Linux 由 VPS 隔离栈验收')
      const tag = crypto.randomUUID()
      const command = 'test ! -e "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" && awk \'BEGIN {print "' + tag + '-" (11+32)}\''
      await gateway.writeScenario({ steps: [], variants: [
        { channel: 'worker', startsWith: tag, steps: [
          { type: 'mcp_call', lazy: true, server: 'hachimi_workbench', name: 'wait_for',
            arguments: { command, environment }, expectPrefix: environment === 'tools' ? '持久工具环境不可用' : '{"waiting":false' },
        ] },
      ] })
      await openDot(page, gateway)
      const response = await gateway.request('task-threads', {
        method: 'POST', body: { localId: crypto.randomUUID(), text: tag, title: tag },
      })
      const thread = taskThreadSchema.parse((await response.json()).taskThread)
      await page.getByRole('button', { name: '打开子会话 ' + thread.title }).click()
      const expected = environment === 'tools' ? '未切换环境重试' : tag + '-43'
      const result = pane(page).locator('article[data-variant="assistant"]').filter({ hasText: expected })
      const allow = pane(page).getByRole('group').filter({ hasText: '执行等待命令' }).filter({ hasText: tag })
        .getByRole('button', { name: '允许执行', exact: true })
      await expect(result.or(allow)).toBeVisible({ timeout: 15_000 })
      if (await allow.isVisible()) await allow.click()
      await expect(result).toBeVisible({ timeout: 15_000 })
    },
  )
})

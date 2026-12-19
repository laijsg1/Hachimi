import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import {
  composioAccountSchema,
  cronJobSchema,
  primaryBootstrapSchema,
  taskThreadSchema,
} from '@hachimi/protocol'
import { appsUpstream, redirectUri, sampleKey } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { readTraceArtifact, writeTraceArtifact } from '../../../tools/hachimi-ctl/src/fuzz-trace.ts'
import type { FuzzTraceAction, FuzzTraceEvent } from '../../../tools/hachimi-ctl/src/fuzz-trace.ts'
import {
  captureFailureScreenshot,
  draftBox,
  FUZZ_ARTIFACT_DIR,
  openCloudDesktopPanel,
  openViaProxy,
  recordScenarioDuration,
  settingsDialog,
  startWebFuzzProxy,
  switchSettings,
} from './fixtures/fuzz-harness.ts'
import {
  attachFuzzTelemetry,
  measureTableHeaderGeometry,
  mulberry32,
  replayTraceActions,
  scanEnglishUiChromeCjkLeaks,
  startScrollSampler,
  stopScrollSampler,
} from './fixtures/fuzz-telemetry.ts'
import { navigate, test, waitForConnected, withIsolatedGateway } from './fixtures/isolated-gateway.ts'

test.afterEach(async ({ page }, info) => {
  const status = info.status === 'passed' ? 'passed' : 'failed'
  await recordScenarioDuration(info.title, info.duration, status)
  if (info.status !== 'passed') {
    await captureFailureScreenshot(page, info, info.title)
  }
})

test.describe('1. Streaming wide Markdown table across theme and viewport switches', () => {
  test.use({ scenario: 'dynamic' })

  test('wide table streaming preserves header geometry, zero overflow, and scroll stability', async ({ page, gateway }) => {
    const chunk1 = [
      '架构隔离方案实时对比：',
      '',
      '| 核心隔离方案对比维度与架构边界说明 (Isolation Scope) | 跨端隔离策略标识_hachimi_scoped_worker_broker_port_verification_header_token | Docker (runc) | 年化 5% | 隔离级别 | 备注 |',
      '| :--- | :--- | :--- | ---: | :--- | :--- |',
      '| Linux Worker 沙箱边界与进程隔离能力 | 启用 bubblewrap 与独立网络命名空间，阻断未授权端口回连 | 容器级隔离 | 46.58 万<br>*(+10.58万)* | 高 | 生产默认 |',
    ].join('\n')
    const chunk2 = [
      '\n| macOS 本机模式隔离与工作区边界 | 通过 seatbelt 规则限制写入范围，仅允许授权目录 | 进程级隔离 | 51.92 万<br>*(+15.92万)* | 中高 | 本机开发 |',
      '| 跨端配对网关隔离与票据校验 | 单次短时 WS 票据与主从设备吊销隔离 | 令牌级隔离 | 69.01 万<br>*(+33.01万)* | 高 | 全端生效 |',
    ].join('\n')

    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: '流式宽表压力测试',
        steps: [
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk1 } } },
          { type: 'gate', name: 'wide-table-mid-stream' },
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk2 } } },
        ],
      }],
    })

    const proxy = await startWebFuzzProxy(gateway.url)
    const telemetry = await attachFuzzTelemetry(page)
    try {
      await openViaProxy(page, gateway, proxy.url)
      await startScrollSampler(page)

      const main = page.getByRole('main')
      await draftBox(main).fill('流式宽表压力测试')
      await main.getByRole('button', { name: '发送', exact: true }).click()
      await gateway.waitForGate('wide-table-mid-stream', 15_000)

      // Mid-stream: switch theme light -> dark and viewport Desktop 1280x800 -> Mobile 390x844
      await switchSettings(page, 'zh-CN', { theme: 'dark' })
      await page.setViewportSize({ width: 390, height: 844 })
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

      await gateway.release('wide-table-mid-stream')
      const bubble = main.locator('article[data-variant="assistant"]').last()
      await expect(bubble).toContainText('全端生效', { timeout: 15_000 })

      const mobileDarkGeo = await measureTableHeaderGeometry(page)
      expect(mobileDarkGeo.found).toBe(true)
      expect(mobileDarkGeo.ok, JSON.stringify(mobileDarkGeo)).toBe(true)
      expect(mobileDarkGeo.docOverflow).toBe(0)
      expect(mobileDarkGeo.nestedClipped).toBe(false)

      // Switch back to Desktop 1280x800 & Light theme and re-verify geometry
      await page.setViewportSize({ width: 1280, height: 800 })
      await switchSettings(page, 'zh-CN', { theme: 'light' })
      const desktopLightGeo = await measureTableHeaderGeometry(page)
      expect(desktopLightGeo.ok, JSON.stringify(desktopLightGeo)).toBe(true)
      expect(desktopLightGeo.docOverflow).toBe(0)

      const scrollReport = await stopScrollSampler(page)
      expect(scrollReport.ok, JSON.stringify(scrollReport)).toBe(true)
      expect(telemetry.hardErrors()).toEqual([])
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      await proxy.close()
    }
  })
})

test.describe('2. Deterministic foreground-subsession WS disconnect via fuzz-proxy', () => {
  test.use({ scenario: 'dynamic', workerSlots: 2 })

  test('suppresses foreground subsession briefing across disconnect while delivering background check-in', async ({ page, gateway }) => {
    const tag = crypto.randomUUID().slice(0, 8)
    const observed = '前台子会话 ' + tag
    const background = '后台子会话 ' + tag
    const chunk = (text: string) => ({
      type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    })
    await gateway.writeScenario({
      steps: [],
      variants: [
        { channel: 'worker', startsWith: observed, steps: [{ type: 'gate', name: 'fg-before-result' }, chunk('前台完成 ' + tag)] },
        { channel: 'worker', startsWith: background, steps: [chunk('后台完成 ' + tag)] },
      ],
    })

    const proxy = await startWebFuzzProxy(gateway.url)
    const telemetry = await attachFuzzTelemetry(page)
    telemetry.allowExpectedStatus((url, status) => new URL(url).pathname === '/api/ws-ticket' && status === 503)
    try {
      await openViaProxy(page, gateway, proxy.url)
      const createThread = async (title: string) => {
        const res = await gateway.request('task-threads', {
          method: 'POST', body: { localId: crypto.randomUUID(), text: title, title },
        })
        expect(res.status).toBe(200)
        return taskThreadSchema.parse((await res.json()).taskThread)
      }

      const fgThread = await createThread(observed)
      await gateway.waitForGate('fg-before-result', 15_000)
      await page.getByRole('button', { name: '打开子会话 ' + fgThread.title }).click()
      const pane = page.getByRole('region', { name: '子会话', exact: true })
      await expect(pane).toBeVisible()
      await expect(pane.getByRole('list', { name: '消息' })).toContainText(observed)

      const genBefore = proxy.step().wsGenerations['/ws'] ?? 0
      expect(genBefore).toBeGreaterThanOrEqual(1)

      // Deterministic disconnect + reconnect block via fuzz-proxy
      proxy.blockReconnect(true)
      expect(proxy.disconnect({ path: '/ws', code: 1012, reason: 'fuzz-foreground-drop' })).toBeGreaterThanOrEqual(1)

      // Release foreground subsession while disconnected and run a background control subsession
      await gateway.release('fg-before-result')
      await expect.poll(async () => {
        const res = await gateway.request('task-threads/' + fgThread.sessionId + '/bootstrap?taskThreadsV7=1')
        return taskThreadSchema.parse((await res.json()).taskThread).status
      }).toBe('completed')

      const bgThread = await createThread(background)
      const checkinIds = async () => {
        const res = await gateway.request('primary/bootstrap?taskThreadsV7=1')
        const { tailMessages } = primaryBootstrapSchema.parse(await res.json())
        return tailMessages.flatMap((m) => (m.threadCheckin ? [m.threadCheckin.threadSessionId] : []))
      }
      await expect.poll(checkinIds, { timeout: 15_000 }).toContain(bgThread.sessionId)

      // Unblock reconnect -> generation increments -> foreground settles without duplicate briefing
      proxy.blockReconnect(false)
      await expect.poll(() => proxy.step().wsGenerations['/ws'] ?? 0, { timeout: 15_000 }).toBeGreaterThan(genBefore)
      await expect(pane).toContainText('前台完成 ' + tag, { timeout: 15_000 })

      await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
      await expect(page.locator('button.thread-checkin-source')).toHaveCount(1)
      expect(await checkinIds()).toEqual([bgThread.sessionId])

      // Persistence across reload
      await page.reload()
      await waitForConnected(page)
      await expect(page.locator('button.thread-checkin-source')).toHaveCount(1)
      expect(telemetry.hardErrors()).toEqual([])
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      await proxy.close()
    }
  })
})

test.describe('3. Revoking Device 2 while holding Cloud Desktop takeover lease', () => {
  test.use({ desktopEnabled: true })

  test('kicks Device 2 cleanly, releases takeover lease, and leaves Owner unaffected', async ({ page, browser, gateway }) => {
    const proxy = await startWebFuzzProxy(gateway.url)
    const ownerTelemetry = await attachFuzzTelemetry(page)
    const device2Context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
    const device2Page = await device2Context.newPage()
    const device2Telemetry = await attachFuzzTelemetry(device2Page)
    device2Telemetry.allowExpectedStatus((_url, status) => status === 401)
    device2Telemetry.allowExpectedError(/status of 401|Failed to load resource.*401/u)

    try {
      await openViaProxy(page, gateway, proxy.url, { label: 'Owner Desktop', role: 'owner' })
      const ownerWsGen = proxy.activeConnections().find((c) => c.path === '/ws')?.generation
      expect(ownerWsGen).toBeDefined()

      await openViaProxy(device2Page, gateway, proxy.url, {
        label: 'Device Two', role: 'device', deviceName: 'Device Two',
      })
      const d2WsGen = proxy.activeConnections().find((c) => c.path === '/ws' && c.generation !== ownerWsGen)?.generation
      expect(d2WsGen).toBeDefined()

      // Device 2 opens Cloud Desktop and acquires takeover lease
      await openCloudDesktopPanel(device2Page, 'zh-CN', false)
      const d2Pane = device2Page.getByRole('dialog', { name: '云电脑' })
      await expect(d2Pane.locator('canvas')).toBeVisible()
      await expect.poll(() => d2Pane.locator('canvas').evaluate((canvas: HTMLCanvasElement) =>
        Array.from(canvas.getContext('2d')?.getImageData(0, 0, 1, 1).data ?? []),
      )).toEqual([132, 104, 82, 255])

      const takeoverBtn = d2Pane.getByRole('button', { name: '接管操作' })
      await takeoverBtn.click()
      await expect(takeoverBtn).toHaveAttribute('aria-pressed', 'true')

      // Scope expected revocation strictly to Device 2's active WS/VNC generations (Owner is NEVER exempted!)
      const d2ActiveConnections = proxy.activeConnections().filter(
        (conn) => !(conn.path === '/ws' && conn.generation === ownerWsGen),
      )
      expect(d2ActiveConnections.some((c) => c.path === '/ws' && c.generation === d2WsGen)).toBe(true)
      proxy.markExpectedRevocation(d2ActiveConnections)
      proxy.markExpectedUpgradeRejection(401, '/ws', 2)
      proxy.markExpectedUpgradeRejection(401, '/ws/vnc', 2)

      await navigate(page, '通用')
      const devicesRegion = settingsDialog(page).getByRole('region', { name: '已配对设备' })
      const d2Row = devicesRegion.getByRole('listitem').filter({ hasText: 'Device Two' })
      await expect(d2Row).toBeVisible()
      await d2Row.getByRole('button', { name: '撤销 Device Two', exact: true }).click()
      await d2Row.getByRole('button', { name: '确认撤销', exact: true }).click()
      await expect(d2Row).toHaveCount(0)
      await settingsDialog(page).getByRole('button', { name: '关闭', exact: true }).click()

      // Device 2 is kicked, closes Cloud Desktop, and transitions to authRevoked; Owner's WS generation stays uninterrupted
      await expect(device2Page.getByText('设备授权已失效，请重新配对', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(d2Pane).toHaveCount(0)
      await waitForConnected(page)
      expect(proxy.activeConnections()).toContainEqual({ path: '/ws', generation: ownerWsGen })

      // Owner can immediately open Cloud Desktop and acquire takeover (no leaked 409 lock)
      await openCloudDesktopPanel(page, 'zh-CN', false)
      const ownerPane = page.getByRole('dialog', { name: '云电脑' })
      await expect(ownerPane.locator('canvas')).toBeVisible()
      const ownerTakeover = ownerPane.getByRole('button', { name: '接管操作' })
      await ownerTakeover.click()
      await expect(ownerTakeover).toHaveAttribute('aria-pressed', 'true')
      await ownerPane.getByRole('button', { name: '交还控制' }).click()
      await ownerPane.getByRole('button', { name: '关闭' }).click()

      // Zero unexpected page errors or noVNC 1006 console errors on either device
      const d2Unexpected = device2Telemetry.hardErrors().filter((e) => !e.message.includes('401'))
      expect(d2Unexpected, JSON.stringify(d2Unexpected)).toEqual([])
      expect(ownerTelemetry.hardErrors()).toEqual([])
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      await device2Context.close()
      await proxy.close()
    }
  })
})

test.describe('4. Locale switching while permission card and CommandWaitBar are pending', () => {
  test.use({ scenario: 'dynamic' })

  test('zh-CN <-> en switches cleanly with zero EN UI chrome CJK leaks despite mixed-CJK prose', async ({ page, gateway }) => {
    await gateway.writeScenario({
      steps: [],
      variants: [
        {
          channel: 'worker',
          contains: '登记人工等待',
          steps: [
            {
              type: 'mcp_call',
              server: 'hachimi_workbench',
              name: 'wait_for',
              arguments: { message: '等待任务状态变化' },
              expectPrefix: '{"waiting":true',
            },
            {
              type: 'update',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已进入人工等待状态（中文正文保留）。' } },
            },
          ],
        },
        {
          channel: 'worker',
          contains: '触发审批卡片',
          steps: [
            {
              type: 'permission',
              toolCall: { toolCallId: 'fuzz-cmd-1', kind: 'execute', title: null },
              options: [
                { name: 'Allow once', kind: 'allow_once', optionId: 'fuzz-allow-1' },
                { name: 'Allow always', kind: 'allow_always', optionId: 'fuzz-allow-always' },
                { name: 'Reject once', kind: 'reject_once', optionId: 'fuzz-reject-1' },
              ],
              expect: { outcome: 'selected', optionId: 'fuzz-allow-1' },
            },
            {
              type: 'update',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '审批已完成，结果已写回。' } },
            },
          ],
        },
      ],
    })

    const proxy = await startWebFuzzProxy(gateway.url)
    const telemetry = await attachFuzzTelemetry(page)
    try {
      await openViaProxy(page, gateway, proxy.url)
      const main = page.getByRole('main')

      // 1. Trigger CommandWaitBar (human wait)
      await draftBox(main).fill('请登记人工等待测试_中文混合')
      await main.getByRole('button', { name: '发送', exact: true }).click()
      await expect(page.getByText('等待任务状态变化', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByRole('button', { name: '继续', exact: true })).toBeVisible()

      // 2. Trigger PermissionCard with mixed-CJK prompt
      await draftBox(main).fill('请触发审批卡片_中文任务说明')
      await main.getByRole('button', { name: '发送', exact: true }).click()
      const zhCard = page.getByRole('group', { name: '操作确认', exact: true })
      await expect(zhCard).toBeVisible({ timeout: 15_000 })
      await expect(zhCard.getByRole('button', { name: '允许执行', exact: true })).toBeVisible()

      // 3. Switch zh-CN -> en while BOTH CommandWaitBar and PermissionCard are active
      await switchSettings(page, 'zh-CN', { language: 'en' })
      const enCard = page.getByRole('group', { name: 'Action confirmation', exact: true })
      await expect(enCard).toBeVisible()
      await expect(enCard.getByRole('button', { name: 'Allow', exact: true })).toBeVisible()
      await expect(enCard.getByRole('button', { name: 'Deny', exact: true })).toBeVisible()
      await expect(page.getByText(/Waiting for you/u)).toBeVisible()
      await expect(page.getByText('Waiting for task status change', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Cancel wait', exact: true })).toBeVisible()

      // 4. Scan application-owned EN chrome for CJK leaks (prose bubbles intentionally contain CJK!)
      const scan = await scanEnglishUiChromeCjkLeaks(page)
      expect(scan.ok, JSON.stringify(scan.leaks)).toBe(true)

      // 5. Switch back en -> zh-CN and resolve both cleanly
      await switchSettings(page, 'en', { language: 'zh-CN' })
      await zhCard.getByRole('button', { name: '允许执行', exact: true }).click()
      await expect(zhCard).toHaveCount(0)
      await expect(main.getByText('审批已完成，结果已写回。', { exact: true })).toBeVisible({ timeout: 15_000 })
      await page.getByRole('button', { name: '取消等待', exact: true }).click()
      await expect(page.getByRole('button', { name: '取消等待', exact: true })).toHaveCount(0)

      expect(telemetry.hardErrors()).toEqual([])
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      await proxy.close()
    }
  })
})

test.describe('5. Multiline draft preservation under manual WS barrier', () => {
  test.use({ scenario: 'dynamic' })

  test('preserves multiline draft across resize/theme/locale switches while settlement frame is held', async ({ page, gateway }) => {
    const settleToken = 'BARRIER_SETTLE_TOKEN_' + crypto.randomUUID().slice(0, 8)
    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: '触发手动屏障',
        steps: [
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终回复：' + settleToken } } },
        ],
      }],
    })

    const proxy = await startWebFuzzProxy(gateway.url)
    const telemetry = await attachFuzzTelemetry(page)
    try {
      await openViaProxy(page, gateway, proxy.url)
      const main = page.getByRole('main')

      // Hold the very first server->client frame containing settleToken (blocks preview + settlement in FIFO order)
      const barrier = proxy.hold({
        direction: 'server->client',
        matchText: settleToken,
      })

      await draftBox(main).fill('触发手动屏障')
      await main.getByRole('button', { name: '发送', exact: true }).click()
      const matched = await barrier.reached
      expect(matched.matched).toBe(true)

      // While settlement frame is held, edit a multiline draft, toggle theme/locale, and resize
      const multilineDraft = 'Line one of unsent draft\nLine two with details\nLine three preserved'
      await draftBox(main).fill(multilineDraft)
      await expect(draftBox(main)).toHaveValue(multilineDraft)

      await switchSettings(page, 'zh-CN', { theme: 'dark', language: 'en' })
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(draftBox(main, 'en')).toHaveValue(multilineDraft)
      await expect(main).not.toContainText(settleToken)

      await page.setViewportSize({ width: 1280, height: 800 })
      const outcome = barrier.release()
      expect(outcome?.releasedBy).toBe('manual')

      await expect(main).toContainText(settleToken, { timeout: 15_000 })
      await expect(draftBox(main, 'en')).toHaveValue(multilineDraft)
      expect(telemetry.hardErrors()).toEqual([])
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      await proxy.close()
    }
  })
})

test.describe('6. Composio Mock OAuth + Ambient Invite + Reminder across reconnect', () => {
  test('delivers ambient invite and scheduled reminder cleanly across WS disconnect/reconnect', async ({ page }, info) => {
    const provider = await appsUpstream()
    const tempDir = await mkdtemp(join(tmpdir(), 'hachimi-fuzz-ambient-'))
    const clock = join(tempDir, 'clock')
    await writeFile(clock, String(Date.now()))

    try {
      await withIsolatedGateway({
        scenario: 'ambient-automation',
        appsProvider: { url: provider.url, callback: redirectUri, ambientClock: clock },
      }, async (gateway) => {
        const proxy = await startWebFuzzProxy(gateway.url)
        const telemetry = await attachFuzzTelemetry(page)
        telemetry.allowExpectedStatus((url, status) => new URL(url).pathname === '/api/ws-ticket' && status === 503)
        try {
          await openViaProxy(page, gateway, proxy.url)

          // Connect Gmail via Composio mock OAuth -> triggers Ambient invite card
          expect((await gateway.request('apps/composio/key', { method: 'POST', body: { key: sampleKey } })).status).toBe(204)
          const createAcc = await gateway.request('apps/composio/accounts', {
            method: 'POST', body: { label: 'Fuzz 邮箱', toolkit: 'gmail' },
          })
          expect(createAcc.status).toBe(201)
          const { id } = composioAccountSchema.parse(await createAcc.json())
          expect((await gateway.request(`apps/composio/accounts/${id}/connect`, { method: 'POST' })).ok).toBe(true)
          expect((await gateway.request('apps/oauth/complete', {
            method: 'POST', body: { callbackUrl: provider.composioCallback().href },
          })).ok).toBe(true)

          const inviteCard = page.getByRole('region', { name: 'Fuzz 邮箱 只读感知邀请' })
          await expect(inviteCard).toBeVisible({ timeout: 15_000 })

          // Schedule a short one-shot reminder, then drop WS before it fires
          const { session } = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
          const reminderText = '断线重连提醒验证 ' + crypto.randomUUID().slice(0, 6)
          const created = await gateway.request('reminders', {
            method: 'POST',
            body: { sessionId: session.id, message: reminderText, runAt: new Date(Date.now() + 2200).toISOString(), timeZone: 'UTC' },
          })
          expect(created.status).toBe(201)
          const job = cronJobSchema.parse(await created.json())

          const genBefore = proxy.step().wsGenerations['/ws'] ?? 0
          proxy.blockReconnect(true)
          proxy.disconnect({ path: '/ws', code: 1012, reason: 'reminder-reconnect-test' })

          // Wait until reminder fires on server while client WS is offline
          await expect.poll(async () => {
            const body = await (await gateway.request('reminders?v=2')).json() as { reminders: unknown }
            return cronJobSchema.array().parse(body.reminders).find((entry) => entry.id === job.id)?.status
          }, { timeout: 15_000 }).toBe('completed')

          // Reconnect and verify both reminder delivery and actionable ambient invite
          proxy.blockReconnect(false)
          await expect.poll(() => proxy.step().wsGenerations['/ws'] ?? 0, { timeout: 15_000 }).toBeGreaterThan(genBefore)

          const reminderCard = page.getByRole('region', { name: '定时提醒' })
          await expect(reminderCard.getByText(reminderText, { exact: true })).toBeVisible({ timeout: 15_000 })
          await expect(inviteCard).toBeVisible()
          await inviteCard.getByRole('button', { name: '暂不开启' }).click()
          await expect(inviteCard).toHaveCount(0)

          // Persistence across reload
          await page.reload()
          await waitForConnected(page)
          await expect(reminderCard.getByText(reminderText, { exact: true })).toBeVisible()
          expect(telemetry.hardErrors()).toEqual([])
          expect(proxy.step().hardErrors).toEqual([])
        } finally {
          await proxy.close()
        }
      }, info)
    } finally {
      await provider.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})

type SharedExecContext = {
  page: Parameters<typeof switchSettings>[0]
  proxy: Awaited<ReturnType<typeof startWebFuzzProxy>>
  locale: 'zh-CN' | 'en'
}

async function executeSharedFuzzAction(ctx: SharedExecContext, action: FuzzTraceAction) {
  const { page, proxy } = ctx
  if (action.kind === 'resize') {
    if (!action.viewport) throw new Error(`Action #${action.seq} resize missing viewport`)
    await page.setViewportSize(action.viewport)
  } else if (action.kind === 'custom') {
    const op = action.detail?.op
    if (op === 'switch_theme' && (action.value === 'light' || action.value === 'dark')) {
      ctx.locale = await switchSettings(page, ctx.locale, { theme: action.value })
    } else if (op === 'switch_locale' && (action.value === 'zh-CN' || action.value === 'en')) {
      ctx.locale = await switchSettings(page, ctx.locale, { language: action.value })
      if (ctx.locale === 'en') {
        const scan = await scanEnglishUiChromeCjkLeaks(page)
        expect(scan.ok, JSON.stringify(scan.leaks)).toBe(true)
      }
    } else if (op === 'settings_tabs') {
      const identityPrefix = ctx.locale === 'en' ? /^Hachimi, Settings & Management/u : /^Hachimi，设置与管理/u
      await page.getByRole('button', { name: identityPrefix }).click()
      const nav = page.getByRole('navigation', { name: ctx.locale === 'en' ? 'Settings categories' : '管理分类', exact: true })
      const tabs = ctx.locale === 'en' ? ['Memory', 'Automation', 'About', 'General'] : ['记忆', '自动化', '关于', '通用']
      for (const tab of tabs) {
        await nav.getByRole('button', { name: tab, exact: true }).click()
      }
      if (ctx.locale === 'en') {
        const scan = await scanEnglishUiChromeCjkLeaks(page)
        expect(scan.ok, JSON.stringify(scan.leaks)).toBe(true)
      }
      await settingsDialog(page, ctx.locale).getByRole('button', { name: ctx.locale === 'en' ? 'Close' : '关闭', exact: true }).click()
    } else if (op === 'send_with_hold') {
      const payload = typeof action.value === 'string' && action.value.length > 0 ? action.value : `fuzz-ping ${action.seq}`
      const hold = proxy.hold({ direction: 'server->client', matchText: 'fuzz-pong-ok' })
      const main = page.getByRole('main')
      await draftBox(main, ctx.locale).fill(payload)
      await main.getByRole('button', { name: ctx.locale === 'en' ? 'Send' : '发送', exact: true }).click()
      const matched = await hold.reached
      expect(matched.matched).toBe(true)
      const outcome = hold.release()
      expect(outcome?.releasedBy).toBe('manual')
      await expect(main).toContainText('fuzz-pong-ok', { timeout: 15_000 })
    } else {
      throw new Error(`Unknown custom fuzz action op: ${String(op)}`)
    }
  } else {
    throw new Error(`Unsupported fuzz action kind: ${action.kind}`)
  }
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
}

test.describe('7. Seeded PRNG exploration walk & deterministic trace replay', () => {
  test.use({ scenario: 'dynamic' })

  test('Seeded PRNG exploration walk writes sanitized repro-trace.json and supports deterministic replay', async ({ page, gateway }) => {
    const seed = Number(process.env.HACHIMI_FUZZ_SEED ?? '1337') || 1337
    const replayPath = process.env.HACHIMI_FUZZ_REPLAY

    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: 'fuzz-ping',
        steps: [{
          type: 'update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fuzz-pong-ok' } },
        }],
      }],
    })

    const proxy = await startWebFuzzProxy(gateway.url)
    const telemetry = await attachFuzzTelemetry(page)
    const attemptedActions: FuzzTraceAction[] = []
    const events: FuzzTraceEvent[] = []
    const visited = new Set<string>()
    let failedStep: number | null = null
    let failureMessage: string | null = null

    try {
      await openViaProxy(page, gateway, proxy.url)
      const ctx: SharedExecContext = { page, proxy, locale: 'zh-CN' }

      if (replayPath) {
        const loaded = await readTraceArtifact(replayPath)
        const result = await replayTraceActions(page, loaded.actions, {
          onCustom: (action) => executeSharedFuzzAction(ctx, action),
        })
        expect(result.replayed).toBe(loaded.actions.length)
        expect(result.replayed).toBeGreaterThanOrEqual(8)
        expect(telemetry.hardErrors()).toEqual([])
        expect(proxy.step().hardErrors).toEqual([])
        return
      }

      // Exploration walk biased toward unseen transitions using the exact same shared executor as replay
      const rng = mulberry32(seed)
      const transitions = [
        'theme_dark',
        'locale_en',
        'viewport_mobile',
        'settings_tabs',
        'send_with_hold',
        'viewport_desktop',
        'locale_zh',
        'theme_light',
      ] as const

      for (let stepIdx = 0; stepIdx < transitions.length; stepIdx += 1) {
        const unseen = transitions.filter((name) => !visited.has(name))
        const pool = unseen.length > 0 ? unseen : [...transitions]
        const choice = pool[Math.floor(rng() * pool.length)]!
        visited.add(choice)
        events.push({ atMs: Date.now(), kind: 'transition', scenario: 'prng-walk', detail: { choice, stepIdx } })

        const seq = stepIdx + 1
        let action: FuzzTraceAction
        if (choice === 'theme_dark' || choice === 'theme_light') {
          action = { seq, atMs: Date.now(), kind: 'custom', value: choice === 'theme_dark' ? 'dark' : 'light', detail: { op: 'switch_theme' } }
        } else if (choice === 'locale_en' || choice === 'locale_zh') {
          action = { seq, atMs: Date.now(), kind: 'custom', value: choice === 'locale_en' ? 'en' : 'zh-CN', detail: { op: 'switch_locale' } }
        } else if (choice === 'viewport_mobile' || choice === 'viewport_desktop') {
          action = {
            seq,
            atMs: Date.now(),
            kind: 'resize',
            viewport: choice === 'viewport_mobile' ? { width: 390, height: 844 } : { width: 1280, height: 800 },
          }
        } else if (choice === 'settings_tabs') {
          action = { seq, atMs: Date.now(), kind: 'custom', detail: { op: 'settings_tabs' } }
        } else {
          action = { seq, atMs: Date.now(), kind: 'custom', value: `fuzz-ping-${seed}-${seq}`, detail: { op: 'send_with_hold' } }
        }

        // Record intent BEFORE executing so any failure still yields a reproducible trace!
        attemptedActions.push(action)
        try {
          await executeSharedFuzzAction(ctx, action)
        } catch (error) {
          failedStep = seq
          failureMessage = error instanceof Error ? error.message : String(error)
          throw error
        }
      }

      expect(telemetry.hardErrors()).toEqual([])
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      if (!replayPath) {
        const trace = proxy.exportTrace(
          attemptedActions,
          { seed, visited: Array.from(visited), failedStep, failureMessage },
          { seed, scenario: 'prng-walk', events, hardErrors: telemetry.hardErrors() },
        )
        const tracePath = join(FUZZ_ARTIFACT_DIR, 'repro-trace.json')
        await writeTraceArtifact(tracePath, trace)
        if (failedStep === null) {
          const persisted = await readTraceArtifact(tracePath)
          expect(persisted.version).toBe(1)
          expect(persisted.seed).toBe(seed)
          expect(persisted.actions.length).toBe(8)
          expect(JSON.stringify(persisted)).not.toContain('hachimi-pair-v1:')
        }
      }
      await proxy.close()
    }
  })
})

test.describe('8. Bug-detection sensitivity self-test', () => {
  test.use({ scenario: 'dynamic' })

  test('catches injected wide-table header bleed, in-bubble EN chrome CJK leak, scroll oscillation, and unknown replay actions', async ({ page, gateway }) => {
    const tableMd = [
      '| Extremely_Long_Unbroken_Header_Column_Identifier_Alpha_Beta_Gamma | Column B | Column C |',
      '| :--- | :--- | :--- |',
      '| Row 1 value | Row 1 B | Row 1 C |',
    ].join('\n')

    await gateway.writeScenario({
      steps: [],
      variants: [{
        channel: 'worker',
        contains: 'sensitivity-probe',
        steps: [{
          type: 'update',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tableMd } },
        }],
      }],
    })

    const proxy = await startWebFuzzProxy(gateway.url)
    try {
      await openViaProxy(page, gateway, proxy.url)
      const main = page.getByRole('main')
      await draftBox(main).fill('sensitivity-probe 中文用户正文')
      await main.getByRole('button', { name: '发送', exact: true }).click()
      await expect(main.locator('.dot-markdown-table-wrap')).toBeVisible({ timeout: 15_000 })

      // 1. Wide-table header bleed self-test
      const cleanGeo = await measureTableHeaderGeometry(page)
      expect(cleanGeo.ok).toBe(true)

      await page.evaluate(() => {
        const th = document.querySelector('.dot-markdown-table-wrap thead th') as HTMLElement | null
        if (th) {
          th.style.whiteSpace = 'nowrap'
          th.style.overflow = 'visible'
          th.style.maxWidth = '32px'
          th.style.width = '32px'
          th.style.display = 'inline-block'
        }
      })
      const brokenGeo = await measureTableHeaderGeometry(page)
      expect(brokenGeo.ok).toBe(false)
      expect(brokenGeo.headerIssues.some((issue) => issue.overflowRight || issue.cellClipped)).toBe(true)

      // 2. EN UI chrome CJK leak inside .thread-bubble self-test (while user prose intentionally contains CJK!)
      await switchSettings(page, 'zh-CN', { language: 'en' })
      expect((await scanEnglishUiChromeCjkLeaks(page)).ok).toBe(true)

      await page.evaluate(() => {
        const bubble = document.querySelector('article[data-variant="assistant"] .thread-bubble')
        if (bubble) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'fuzz-injected-bubble-ctrl'
          btn.textContent = '未翻译气泡按钮'
          bubble.appendChild(btn)
        }
      })
      const leakyScan = await scanEnglishUiChromeCjkLeaks(page)
      expect(leakyScan.ok).toBe(false)
      expect(leakyScan.leaks.some((item) => item.text.includes('未翻译气泡按钮'))).toBe(true)
      await page.evaluate(() => document.querySelector('.fuzz-injected-bubble-ctrl')?.remove())

      // 3. Scroll oscillation detector self-test targeting .dot-scroll
      await startScrollSampler(page)
      await page.evaluate(() => new Promise<void>((resolve) => {
        const host = document.querySelector('.dot-scroll') as HTMLElement | null
        if (!host) return resolve()
        const spacer = document.createElement('div')
        spacer.id = 'fuzz-scroll-spacer'
        spacer.style.height = '2400px'
        host.appendChild(spacer)
        const positions = [0, 600, 120, 700, 80, 750]
        let idx = 0
        const step = () => {
          host.scrollTop = positions[idx++]!
          if (idx < positions.length) requestAnimationFrame(step)
          else resolve()
        }
        requestAnimationFrame(step)
      }))
      const scrollOsc = await stopScrollSampler(page)
      await page.evaluate(() => document.getElementById('fuzz-scroll-spacer')?.remove())
      expect(scrollOsc.targetFound).toBe(true)
      expect(scrollOsc.sampleCount).toBeGreaterThan(0)
      expect(scrollOsc.ok).toBe(false)
      expect(scrollOsc.oscillations).toBeGreaterThan(0)
      expect(scrollOsc.backwardJumps).toBeGreaterThan(0)

      // 4. Genuine replay of supported actions + strict rejection of unknown actions
      const selfActions: FuzzTraceAction[] = [
        { seq: 1, atMs: Date.now(), kind: 'resize', viewport: { width: 390, height: 844 } },
        { seq: 2, atMs: Date.now(), kind: 'custom', value: 'dark', detail: { op: 'switch_theme' } },
        { seq: 3, atMs: Date.now(), kind: 'resize', viewport: { width: 1280, height: 800 } },
      ]
      const defectTrace = proxy.exportTrace(
        selfActions,
        { detectedHeaderIssues: brokenGeo.headerIssues.length, detectedCjkLeaks: leakyScan.leaks.length, detectedOscillations: scrollOsc.oscillations },
        { seed: 9999, scenario: 'sensitivity-self-test' },
      )
      const selfTestTracePath = join(FUZZ_ARTIFACT_DIR, 'sensitivity-self-test-trace.json')
      await writeTraceArtifact(selfTestTracePath, defectTrace)
      const roundTripped = await readTraceArtifact(selfTestTracePath)
      const ctx: SharedExecContext = { page, proxy, locale: 'en' }
      const replayRes = await replayTraceActions(page, roundTripped.actions, {
        onCustom: (action) => executeSharedFuzzAction(ctx, action),
      })
      expect(replayRes.replayed).toBe(3)

      await expect(
        replayTraceActions(page, [{ seq: 1, atMs: Date.now(), kind: 'custom', detail: { op: 'nonexistent_op' } }], {
          onCustom: (action) => executeSharedFuzzAction(ctx, action),
        }),
      ).rejects.toThrow(/Unknown custom fuzz action op/u)
    } finally {
      await proxy.close()
    }
  })
})

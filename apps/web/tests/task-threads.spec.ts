import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { primaryMessageResponseSchema, taskThreadBootstrapSchema, taskThreadPrimaryBootstrapSchema, taskThreadSchema } from '@hachimi/protocol'
import { seedThreadHistory } from '../../../tools/hachimi-ctl/tests/support/seed-thread-history.ts'
import { openDot, test } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'
import { installFakeAudioCapture } from './fixtures/voice.ts'

test.use({ projectFixtures: true, desktopEnabled: true, workerSlots: 2, vaultEnabled: true })

async function create(gateway: Gateway, title: string, cwd?: string) {
  const response = await gateway.request('task-threads', {
    method: 'POST', body: { localId: crypto.randomUUID(), text: title, title, cwd },
  })
  expect(response.status).toBe(200)
  const { taskThread } = await response.json()
  return taskThreadSchema.parse(taskThread)
}

const draft = (scope: Page | Locator) => scope.getByRole('textbox', { name: '任务', exact: true })
const pane = (page: Page) => page.getByRole('region', { name: '子会话', exact: true })

async function send(scope: Page | Locator, text: string) {
  await draft(scope).fill(text)
  await scope.getByRole('button', { name: '发送', exact: true }).click()
}

async function openTaskDrawerBySwipe(page: Page) {
  const accepted = await page.getByRole('main').locator('.session-content').evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const x0 = Math.round(rect.left + rect.width * 0.65)
    const y0 = Math.round(rect.top + 40)
    const dispatch = (type: string, x: number, y: number) => {
      const touch = { identifier: 1, target: element, clientX: x, clientY: y }
      const ending = type === 'touchend' || type === 'touchcancel'
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperties(event, {
        touches: { value: ending ? [] : [touch] },
        changedTouches: { value: [touch] },
      })
      element.dispatchEvent(event)
      return event.defaultPrevented
    }
    dispatch('touchstart', x0, y0)
    const moved = dispatch('touchmove', x0 - 165, y0 + 2)
    dispatch('touchend', x0 - 165, y0 + 2)
    return moved
  })
  expect(accepted).toBe(true)
}

async function switchThread(page: Page, title: string, mobile: boolean) {
  if (mobile && await pane(page).isVisible()) {
    await pane(page).locator('.task-title-capsule').click()
    await page.getByRole('dialog', { name: '切换对话' }).getByRole('button', { name: title, exact: true }).click()
    return
  }
  if (mobile) {
    await openTaskDrawerBySwipe(page)
  } else {
    await page.getByRole('button', { name: /^后台进行中/u })
      .or(page.getByRole('button', { name: /^任务与子会话/u })).first().click()
  }
  const drawer = page.getByRole('dialog', { name: '任务与子会话' })
  await drawer.getByRole('button', { name: '查看 ' + title, exact: true })
    .or(drawer.getByRole('button', { name: title, exact: true })).first().click()
}

test('idle chrome, fork path, unified active strip, and one live anchor per thread', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  await expect(page.getByRole('navigation', { name: '活跃子会话' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '+ 新任务' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^任务与子会话/u })).toHaveCount(0)
  await expect(pane(page)).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('idle-primary.png') })
  const sockets: string[] = []
  page.on('websocket', (socket) => { if (new URL(socket.url()).pathname === '/ws') sockets.push(socket.url()) })
  if (gateway.projectDirectory) {
    const previous = await create(gateway, '项目历史', gateway.projectDirectory)
    await expect(page.getByRole('button', { name: '打开子会话 ' + previous.title })).toBeVisible()
  }
  const primary = page.getByRole('main')
  await draft(primary).fill('主会话未发出的草稿')
  if (!info.project.use.isMobile) {
    await page.keyboard.press('Control+Shift+k')
    await expect(pane(page)).toHaveCount(0)
  }

  const primaryReply = await gateway.request('primary/messages', { method: 'POST', body: { localId: 'for-fork', text: '先在主线上讨论' } })
  const { message } = primaryMessageResponseSchema.parse(await primaryReply.json())
  const source = primary.locator('[data-message-id="' + message.id + '"]')
  await source.locator('.thread-bubble').focus()
  await expect(source.getByRole('button', { name: '转入子会话' })).toBeVisible()
  const active = pane(page)
  const fork = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/task-threads' && r.request().method() === 'POST')
  await source.getByRole('button', { name: '转入子会话' }).click()
  await expect(active).toBeVisible()
  await expect(active.getByRole('button', { name: '直接开始对话', exact: true })).toBeEnabled()
  if (gateway.projectDirectory) {
    const dir = active.getByRole('button', { name: '📁 demo-repo', exact: true })
    await dir.click()
    await expect(dir).toHaveAttribute('aria-pressed', 'true')
  }
  await active.getByRole('button', { name: '直接开始对话', exact: true }).click()
  const inherited = await fork
  expect(inherited.status()).toBe(200)
  const payload = inherited.request().postDataJSON() as { fromMessageId?: string; cwd?: string }
  expect(payload.fromMessageId).toBe(message.id)
  expect(payload.cwd).toBe(gateway.projectDirectory)
  const forked = taskThreadSchema.parse((await inherited.json()).taskThread)
  await expect(active).toBeVisible()
  await active.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect(draft(primary)).toHaveValue('主会话未发出的草稿')
  await expect(primary.locator('[data-message-id="' + forked.anchorMessageId + '"]')).toHaveCount(1)
  const state = taskThreadPrimaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap?taskThreads=2')).json())
  expect(state.tailMessages.filter(({ taskThread }) => taskThread?.sessionId === forked.sessionId)).toHaveLength(1)
  expect(sockets).toEqual([])
  await page.screenshot({ path: info.outputPath('primary-anchors.png') })
})

test('preserves separate drafts and message-relative scrolling through A → B → A', async ({ page, gateway }, info) => {
  await installFakeAudioCapture(page)
  const patchVoice = await gateway.request('voice/config', {
    method: 'PATCH',
    body: { provider: 'openai', openaiApiKey: 'test-openai-key-1234' },
  })
  expect(patchVoice.status).toBe(200)
  let sendLateVoiceFrame: (() => void) | undefined
  await page.routeWebSocket(/\/api\/voice\/stream/, (ws) => {
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const msg = JSON.parse(raw) as { type: string }
      if (msg.type === 'start') {
        ws.send(JSON.stringify({ type: 'ready', sessionId: 'thread-voice-1', provider: 'openai', source: 'custom', sampleRate: 24000 }))
        sendLateVoiceFrame = () => ws.send(JSON.stringify({ type: 'final', segmentId: 'late-1', text: '迟到的口述' }))
      }
    })
  })
  const a = await create(gateway, 'Alpha 会话')
  const b = await create(gateway, 'Beta 会话')
  seedThreadHistory(gateway.database, a.sessionId, 'Alpha', 75)
  seedThreadHistory(gateway.database, b.sessionId, 'Beta', 75)
  await openDot(page, gateway)
  await draft(page.getByRole('main')).fill('Primary draft')
  const mobile = info.project.name.includes('iPhone') || Boolean(info.project.use.isMobile)
  await switchThread(page, a.title, mobile)
  const active = pane(page)
  await expect(active.getByText('Alpha 滚动记录 75', { exact: true })).toBeVisible()
  await draft(active).fill('Alpha draft')
  await active.getByRole('button', { name: '加载更早消息' }).click()
  await expect(active.getByText('Alpha 滚动记录 3', { exact: true })).toBeAttached()
  const alphaRow = active.getByRole('list', { name: '消息' }).getByText('Alpha 滚动记录 22', { exact: true })
  const alphaBubble = alphaRow.locator('xpath=ancestor::div[contains(@class,"thread-bubble")]')
  await alphaBubble.focus()
  await alphaBubble.locator('xpath=..').getByRole('button', { name: '引用', exact: true }).click()
  await active.locator('input[type="file"]').setInputFiles({
    name: 'alpha-note.txt', mimeType: 'text/plain', buffer: Buffer.from('Alpha owns this attachment'),
  })
  const chip = active.getByRole('list', { name: '待发送附件' })
  await expect(chip.getByText('alpha-note.txt', { exact: true })).toBeVisible()
  await expect(chip.getByRole('status')).toHaveCount(0)
  await active.getByRole('button', { name: '语音输入', exact: true }).click()
  const alphaBox = () => alphaRow.evaluate((row) => {
    const host = row.closest('.dot-scroll')!
    return Math.round(row.getBoundingClientRect().top - host.getBoundingClientRect().top)
  })
  await alphaRow.evaluate((row) => {
    const host = row.closest('.dot-scroll')!
    host.scrollTop += row.getBoundingClientRect().top - host.getBoundingClientRect().top - 42
  })
  await expect.poll(alphaBox).toBe(42)
  await active.getByRole('button', { name: '滚动到底部' }).waitFor({ state: 'visible' })
  await switchThread(page, b.title, mobile)
  await expect(active.getByText('Beta 滚动记录 75', { exact: true })).toBeVisible()
  await expect(active.getByText(/Alpha 滚动记录/)).toHaveCount(0)
  await draft(active).fill('Beta draft')
  await expect(active.getByLabel('待发送引用')).toHaveCount(0)
  await expect(chip).toHaveCount(0)
  sendLateVoiceFrame?.()
  await expect(draft(active)).toHaveValue('Beta draft')
  await switchThread(page, a.title, mobile)
  await expect(draft(active)).toHaveValue('Alpha draft')
  await expect(chip.getByText('alpha-note.txt', { exact: true })).toBeVisible()
  await expect(active.getByLabel('待发送引用')).toContainText('Alpha 滚动记录 22')
  await expect.poll(alphaBox).toBe(42)
  await switchThread(page, b.title, mobile)
  await expect(draft(active)).toHaveValue('Beta draft')
  await active.getByRole('button', { name: '返回主对话' }).click()
  await expect(draft(page.getByRole('main'))).toHaveValue('Primary draft')
  await page.screenshot({ path: info.outputPath('preserved-primary-draft.png') })
})

test.describe('桌面端分栏布局与云电脑协同', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop layout')

  test('desktop widths, keyboard and pointer resize, Settings and Cloud Desktop lease coexist', async ({ page, gateway }, info) => {
    const thread = await create(gateway, '桌面布局')
  await openDot(page, gateway)
  await switchThread(page, thread.title, false)
  const active = pane(page)
  const width = async () => (await active.boundingBox())!.width
  await expect.poll(width).toBeCloseTo(639, 0)
  await active.getByRole('button', { name: '铺满' }).click()
  await expect.poll(width).toBeCloseTo(1280, 0)
  await active.getByRole('button', { name: '分栏' }).click()
  const separator = page.getByRole('separator', { name: '调整子会话宽度' })
  await separator.press('ArrowLeft')
  await expect.poll(width).toBeCloseTo(663, 0)
  const box = (await separator.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + 120)
  await page.mouse.down()
  await page.mouse.move(box.x - 77, box.y + 120, { steps: 8 })
  await page.mouse.up()
  await expect.poll(width).toBeCloseTo(744, 0)
  const persistedWidth = await width()
  await page.reload()
  await switchThread(page, thread.title, false)
  await expect.poll(width).toBeCloseTo(persistedWidth, 0)
  await page.getByRole('button', { name: '云电脑', exact: true }).click()
  const cloud = page.getByRole('dialog', { name: '云电脑' })
  await expect(cloud.locator('canvas')).toBeVisible()
  await expect.poll(() => gateway.screen.connections.at(-1)?.updates ?? 0).toBeGreaterThan(0)
  const readonly = gateway.screen.connections.at(-1)!
  const takeover = cloud.getByRole('button', { name: '接管操作' })
  await takeover.click()
  await expect(takeover).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => gateway.screen.connections.at(-1)).not.toBe(readonly)
  await expect.poll(() => gateway.screen.connections.at(-1)?.updates ?? 0).toBeGreaterThan(0)
  const lease = gateway.screen.connections.at(-1)!
  const requestPaths: string[] = []
  page.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/api/desktop/')) requestPaths.push(new URL(r.url()).pathname) })
  await active.getByRole('button', { name: '铺满' }).click()
  await expect(takeover).toHaveAttribute('aria-pressed', 'true')
  const settingsMaximized = active.getByRole('button', { name: '设置与管理' })
  await settingsMaximized.click()
  await expect(page.getByRole('dialog', { name: '通用', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settingsMaximized).toBeFocused()
  await expect(page.getByRole('main')).toHaveCount(0)
  await expect(active.getByRole('navigation', { name: '活跃子会话' })).toHaveCount(0)
  expect(await width() + (await cloud.boundingBox())!.width).toBeCloseTo(1280, 0)
  await active.getByRole('button', { name: '分栏' }).click()
  await expect(takeover).toHaveAttribute('aria-pressed', 'true')
  const settingsSplit = page.getByRole('button', { name: /^Hachimi，设置与管理/ })
  await settingsSplit.click()
  await expect(page.getByRole('dialog', { name: '通用', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(settingsSplit).toBeFocused()
  expect(gateway.screen.connections.at(-1)).toBe(lease)
  expect(lease.closed).toBe(false)
  expect(requestPaths).toEqual([])
  await page.screenshot({ path: info.outputPath('maximized-with-cloud.png') })
  await active.getByRole('button', { name: '返回主对话' }).click()
  await expect(pane(page)).toHaveCount(0)
  await expect(takeover).toHaveAttribute('aria-pressed', 'true')
})

  test('959 uses a full view and 960 restores the split', async ({ page, gateway }) => {
    const thread = await create(gateway, '断点任务')
    await openDot(page, gateway)
    await switchThread(page, thread.title, false)
    await page.setViewportSize({ width: 959, height: 800 })
    await expect(page.getByRole('main')).toHaveCount(0)
    await expect(pane(page)).toHaveJSProperty('clientWidth', 959)
    await page.setViewportSize({ width: 960, height: 800 })
    await expect(page.getByRole('main')).toBeVisible()
    await expect(pane(page)).toHaveJSProperty('clientWidth', 479)
  })

  test('keeps open Model/Thought PillSelect popovers within bounds across 1280 -> 960 -> 390 -> 1280 resizes and splitter drag', async ({ page, gateway }) => {
    const thread = await create(gateway, '弹层边界回归')
    await openDot(page, gateway)
    await switchThread(page, thread.title, false)
    const active = pane(page)
    const modelButton = active.getByRole('button', { name: '模型', exact: true })
    const thoughtButton = active.getByRole('button', { name: '思考档位', exact: true })
    const modelMenu = active.getByRole('listbox', { name: '模型', exact: true })
    const thoughtMenu = active.getByRole('listbox', { name: '思考档位', exact: true })

    const slot = page.locator('.task-pane-slot')
    const waitPaneSettled = async (expectedMode: 'mobile' | 'balanced') => {
      await expect(slot).toHaveAttribute('data-mode', expectedMode)
      await page.evaluate(async () => {
        const node = document.querySelector('.task-pane-slot')
        if (!node) return
        const anims = node.getAnimations({ subtree: false })
        await Promise.all(anims.map((anim) => anim.finished.catch(() => undefined)))
      })
      await expect.poll(() => page.evaluate(() => {
        const node = document.querySelector('.task-pane-slot')
        if (!node) return null
        return {
          transform: getComputedStyle(node).transform,
          left: Math.round(node.getBoundingClientRect().left),
        }
      })).toMatchObject({ transform: 'none' })
      if (expectedMode === 'mobile') {
        await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('.task-pane-slot')?.getBoundingClientRect().left ?? -1))).toBe(0)
      }
    }

    // Open Model popover in 1280x800 Split View, then resize across breakpoint: 1280 -> 960 -> 390
    await modelButton.click()
    await expect(modelButton).toHaveAttribute('aria-expanded', 'true')
    await expect(modelMenu).toBeVisible()

    await page.setViewportSize({ width: 960, height: 800 })
    await page.setViewportSize({ width: 390, height: 844 })
    await waitPaneSettled('mobile')

    await expect(modelButton).toHaveAttribute('aria-expanded', 'true')
    await expect(modelMenu).toBeVisible()
    const mobileModelBox = (await modelMenu.boundingBox())!
    expect(mobileModelBox.width).toBeGreaterThan(80)
    expect(mobileModelBox.x).toBeGreaterThanOrEqual(7)
    expect(mobileModelBox.x + mobileModelBox.width).toBeLessThanOrEqual(383)

    // Check Thought Level popover near right edge on 390x844 mobile viewport
    await thoughtButton.click()
    await expect(thoughtMenu).toBeVisible()
    const mobileThoughtBox = (await thoughtMenu.boundingBox())!
    expect(mobileThoughtBox.x).toBeGreaterThanOrEqual(7)
    expect(mobileThoughtBox.x + mobileThoughtBox.width).toBeLessThanOrEqual(383)

    // Resize back 390 -> 1280 -> stale mobile shift is cleared/recomputed inside the right split pane
    await page.setViewportSize({ width: 1280, height: 800 })
    await waitPaneSettled('balanced')
    await expect(thoughtButton).toHaveAttribute('aria-expanded', 'true')
    const desktopPaneBox = (await active.boundingBox())!
    const desktopThoughtBox = (await thoughtMenu.boundingBox())!
    expect(desktopThoughtBox.x).toBeGreaterThanOrEqual(desktopPaneBox.x + 7)
    expect(desktopThoughtBox.x + desktopThoughtBox.width).toBeLessThanOrEqual(desktopPaneBox.x + desktopPaneBox.width - 7)

    // Explicit splitter interaction dismisses picker normally, and reopening positions cleanly
    const separator = page.getByRole('separator', { name: '调整子会话宽度' })
    const sepBox = (await separator.boundingBox())!
    await page.mouse.move(sepBox.x + sepBox.width / 2, sepBox.y + 120)
    await page.mouse.down()
    await page.mouse.move(sepBox.x - 60, sepBox.y + 120, { steps: 4 })
    await page.mouse.up()
    await expect(thoughtButton).toHaveAttribute('aria-expanded', 'false')

    await modelButton.click()
    await expect(modelMenu).toBeVisible()
    const resizedPaneBox = (await active.boundingBox())!
    const reopenedModelBox = (await modelMenu.boundingBox())!
    expect(reopenedModelBox.x).toBeGreaterThanOrEqual(resizedPaneBox.x + 7)
    expect(reopenedModelBox.x + reopenedModelBox.width).toBeLessThanOrEqual(resizedPaneBox.x + resizedPaneBox.width - 7)
  })
})

test('groups recent threads by repository inside the unified 任务与子会话 drawer without cluttering header', async ({ page, gateway }, info) => {
  const repo = gateway.projectDirectory
  const another = repo ? join(dirname(repo), 'another-repo') : undefined
  if (another) await mkdir(another)
  async function idleThread(title: string, cwd?: string) {
    const thread = await create(gateway, title, cwd)
    await expect.poll(async () => {
      const response = await gateway.request('task-threads/' + thread.sessionId + '/bootstrap')
      const { activeTasksTotal } = taskThreadBootstrapSchema.parse(await response.json())
      return activeTasksTotal
    }).toBe(0)
    return thread
  }
  const olderA = await idleThread('较早任务 A', repo)
  const olderB = await idleThread('较早任务 B', another)
  for (const title of ['活跃任务 C', '活跃任务 D', '活跃任务 E']) await idleThread(title)
  await openDot(page, gateway)
  await expect(page.getByRole('navigation', { name: '活跃子会话' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^后台进行中/u })).toHaveCount(0)
  const mobile = info.project.name.includes('iPhone') || Boolean(info.project.use.isMobile)
  if (mobile) {
    await expect(page.getByRole('button', { name: /^任务与子会话/u })).toHaveCount(0)
    await openTaskDrawerBySwipe(page)
  } else {
    const trigger = page.getByRole('button', { name: '任务与子会话 (5)', exact: true })
    await expect(trigger).toBeVisible()
    await trigger.click()
  }
  const drawer = page.getByRole('dialog', { name: '任务与子会话' })
  await expect(drawer.getByRole('button', { name: '关闭', exact: true })).not.toBeFocused()
  const recentSection = drawer.getByRole('region', { name: '近期子会话' })
  const [headerBox, recentHeadingBox] = await Promise.all([
    drawer.locator('.drawer-header').boundingBox(),
    recentSection.getByRole('heading', { name: '近期子会话', exact: true }).boundingBox(),
  ])
  expect(recentHeadingBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height)
  await expect(recentSection.getByRole('button')).toHaveCount(5)
  if (repo) {
    await expect(recentSection.getByRole('region', { name: 'demo-repo' })).toContainText(olderA.title)
    await expect(recentSection.getByRole('region', { name: 'another-repo' })).toContainText(olderB.title)
  }
  await page.screenshot({ path: info.outputPath('recent-tasks.png') })
  await recentSection.getByRole('button', { name: olderA.title, exact: true }).click()
  await expect(pane(page)).toBeVisible()
  await expect(drawer).toHaveCount(0)
})

test('unifies active sub-threads in ActiveTasks strip and upgrades anchor card cues', async ({ page, gateway }) => {
  await page.route('**/api/primary/bootstrap?*', async (route) => {
    const response = await route.fetch()
    const state = taskThreadPrimaryBootstrapSchema.parse(await response.json())
    const now = Date.now()
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const anchorMessageId = '22222222-2222-4222-8222-222222222222'
    const anchorMeta = {
      sessionId,
      title: '核对部署配置',
      cwd: gateway.projectDirectory ?? '/repo/demo',
      branchLabel: 'fix/deploy',
      status: 'awaiting_permission' as const,
      statusLabel: '等待确认写入线上配置',
      launchState: 'started' as const,
      config: { routingMode: 'auto' as const, model: null, thoughtLevel: null },
      latestPreview: '第一行摘要：已核对 nginx 配置差异。\n第二行摘要：需要覆盖生产路由参数。\n第三行摘要：点击进入子会话审批。\n第四行将被折叠显示省略号。',
      lastActiveAtMs: now,
      version: 1,
    }
    const thread = {
      ...anchorMeta,
      anchorMessageId,
      createdAtMs: now - 5000,
      updatedAtMs: now,
    }
    await route.fulfill({
      response,
      json: {
        ...state,
        taskThreads: [thread],
        tailMessages: [{
          id: anchorMessageId, localId: null, sessionId: state.session.id, turnId: null, seq: 1,
          role: 'system' as const, kind: 'task_thread_anchor' as const, text: '',
          attachments: [], createdAtMs: now, taskThread: anchorMeta,
        }],
        oldestLoadedSeq: 1,
        syncedSeq: 1,
      },
    })
  })
  await openDot(page, gateway)
  const bar = page.getByRole('button', { name: /^待确认/u })
  await expect(bar).toBeVisible()
  await expect(bar).not.toContainText('核对部署配置')
  await expect(page.locator('.task-capsule')).toHaveCount(0)
  await bar.click()
  const drawer = page.getByRole('dialog', { name: '任务与子会话' })
  await expect(drawer.getByText('核对部署配置', { exact: true })).toBeVisible()
  await expect(drawer.getByText('待确认', { exact: true })).toBeVisible()
  await expect(drawer.getByText('等待确认写入线上配置')).toBeVisible()
  await expect(drawer.getByRole('button', { name: '查看 核对部署配置' })).toBeVisible()

  await drawer.getByRole('button', { name: '关闭' }).click()
  const anchor = page.getByRole('button', { name: '打开子会话 核对部署配置' })
  await expect(anchor).toHaveAttribute('data-status', 'awaiting_permission')
  await expect(anchor).toContainText('待你确认 · 点击处理')
  await expect(anchor).toContainText('等待确认写入线上配置')
  const preview = anchor.locator('.thread-anchor-preview')
  await expect(preview).toHaveCSS('-webkit-line-clamp', '3')
})

test('hides model pickers in primary chat, supports per-thread model config, /compact, and slash menu completion', async ({ page, gateway }, info) => {
  await page.route('**/api/v2/model-capabilities', async (route) => {
    const upstream = await route.fetch()
    const real = await upstream.json() as { providerVersion?: string | null }
    await route.fulfill({
      response: upstream,
      json: {
        providerVersion: real.providerVersion ?? null,
        models: {
          'gemini-4-hydrogen': {
            thoughtOptions: {
              configId: 'thoughtLevel',
              currentValue: 'medium',
              options: [{ value: 'medium', name: 'medium' }, { value: 'high', name: 'high' }],
            },
          },
          'gemini-4-neon': {
            thoughtOptions: {
              configId: 'thoughtLevel',
              currentValue: 'high',
              options: [{ value: 'high', name: 'high' }],
            },
          },
        },
      },
    })
  })
  await openDot(page, gateway)
  const primary = page.getByRole('main')
  await expect(primary.getByRole('button', { name: '模型' })).toHaveCount(0)
  await expect(primary.getByRole('button', { name: '思考档位' })).toHaveCount(0)
  await expect(primary.getByText(/网关共享/)).toHaveCount(0)

  const thread = await create(gateway, '配置与压缩')
  await expect.poll(async () => {
    const response = await gateway.request('task-threads/' + thread.sessionId + '/bootstrap')
    return taskThreadBootstrapSchema.parse(await response.json()).activeTasksTotal
  }).toBe(0)

  const mobile = info.project.name.includes('iPhone') || Boolean(info.project.use.isMobile)
  await switchThread(page, thread.title, mobile)
  const active = pane(page)
  const modelButton = active.getByRole('button', { name: '模型', exact: true })
  const thoughtButton = active.getByRole('button', { name: '思考档位', exact: true })
  await expect(modelButton).toBeVisible()
  await expect(modelButton).not.toContainText('网关共享')
  await expect(thoughtButton).toBeVisible()

  const patchPromise = page.waitForResponse((r) =>
    new URL(r.url()).pathname === `/api/task-threads/${thread.sessionId}/config` && r.request().method() === 'PATCH')
  await modelButton.click()
  await page.getByRole('option', { name: 'gemini-4-neon', exact: true }).click()
  const patchResponse = await patchPromise
  expect(patchResponse.status()).toBe(200)
  expect(patchResponse.request().postDataJSON()).toEqual({ model: 'gemini-4-neon', routingMode: 'pinned' })

  await thoughtButton.click()
  await expect(page.getByRole('listbox', { name: '思考档位' }).getByRole('option')).toHaveText(['high'])
  await thoughtButton.click()

  const slashCompact = page.waitForResponse((r) =>
    new URL(r.url()).pathname === `/api/task-threads/${thread.sessionId}/compact` && r.request().method() === 'POST')
  await send(active, '/compact 保留关键结论')
  const slashResponse = await slashCompact
  expect(slashResponse.status()).toBe(200)
  expect(slashResponse.request().postDataJSON()).toMatchObject({
    localId: expect.any(String),
    instructions: '保留关键结论',
  })
  await expect(draft(active)).toHaveValue('')

  await draft(active).fill('/')
  const compactButton = active.getByRole('button', { name: /整理并压缩上下文/u })
  await expect(compactButton).toBeEnabled()
  await draft(active).dispatchEvent('compositionstart')
  await draft(active).dispatchEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true })
  await draft(active).dispatchEvent('compositionend')
  await expect(compactButton).toBeVisible()
  await draft(active).fill('/')
  await draft(active).press('Shift+Enter')
  await expect(draft(active)).toHaveValue('/\n')
  await draft(active).fill('/')
  if (mobile) await compactButton.tap()
  else await draft(active).press('Enter')
  await expect(draft(active)).toBeFocused()
  await expect(draft(active)).toHaveValue('/compact ')
  await expect(compactButton).toHaveCount(0)
  const manualCompact = page.waitForResponse((r) =>
    new URL(r.url()).pathname === `/api/task-threads/${thread.sessionId}/compact` && r.request().method() === 'POST')
  await active.getByRole('button', { name: '发送', exact: true }).click()
  const buttonResponse = await manualCompact
  expect(buttonResponse.status()).toBe(200)
})

test('renders pending_start confirmation card with inline model picker, start, and dismiss actions', async ({ page, gateway }) => {
  const startId = '33333333-3333-4333-8333-333333333333'
  const dismissId = '44444444-4444-4444-8444-444444444444'
  const now = Date.now()
  const makePending = (sessionId: string, anchorMessageId: string, title: string) => ({
    sessionId,
    anchorMessageId,
    title,
    cwd: gateway.projectDirectory ?? '/repo/demo',
    branchLabel: 'main',
    status: 'pending_start' as const,
    statusLabel: null,
    launchState: 'pending' as const,
    config: { routingMode: 'auto' as const, model: null, thoughtLevel: null },
    latestPreview: null,
    lastActiveAtMs: now,
    createdAtMs: now - 1000,
    updatedAtMs: now,
    version: 1,
  })
  const pendingStart = makePending(startId, '55555555-5555-4555-8555-555555555555', '待启动任务 A')
  const pendingDismiss = makePending(dismissId, '66666666-6666-4666-8666-666666666666', '待取消任务 B')
  const cancelled = { ...pendingDismiss, status: 'cancelled', launchState: 'cancelled', version: 2 }
  let dismissed = false
  let primarySessionId = ''

  await page.route('**/api/primary/bootstrap?*', async (route) => {
    const response = await route.fetch()
    const state = taskThreadPrimaryBootstrapSchema.parse(await response.json())
    primarySessionId = state.session.id
    const toAnchor = (thread: typeof pendingStart, seq: number) => {
      const { anchorMessageId, createdAtMs: _c, updatedAtMs: _u, ...meta } = thread
      return {
        id: anchorMessageId, localId: null, sessionId: state.session.id, turnId: null, seq,
        role: 'system' as const, kind: 'task_thread_anchor' as const, text: '',
        attachments: [], createdAtMs: now, taskThread: meta,
      }
    }
    await route.fulfill({
      response,
      json: {
        ...state,
        taskThreads: [pendingStart, pendingDismiss],
        tailMessages: [toAnchor(pendingStart, 1), toAnchor(pendingDismiss, 2)],
        oldestLoadedSeq: 1,
        syncedSeq: 2,
      },
    })
  })
  await page.route(`**/api/task-threads/${startId}/config`, async (route) => {
    await route.fulfill({
      json: {
        taskThread: {
          ...pendingStart,
          version: 2,
          config: { routingMode: 'pinned', model: 'gemini-4-neon', thoughtLevel: null },
        },
      },
    })
  })
  await page.route(`**/api/task-threads/${startId}/start`, async (route) => {
    await route.fulfill({
      json: {
        taskThread: { ...pendingStart, status: 'queued', launchState: 'started', version: 3 },
        message: {
          id: '77777777-7777-4777-8777-777777777777', sessionId: startId, seq: 1, turnId: '88888888-8888-4888-8888-888888888888',
          localId: 'start:' + startId, createdAtMs: now, role: 'system', text: '开始执行任务 A', attachments: [],
        },
        turn: null,
      },
    })
  })
  await page.route(`**/api/task-threads/${startId}/bootstrap?*`, async (route) => {
    await route.fulfill({
      json: {
        session: { id: startId, title: pendingStart.title, createdAtMs: now, updatedAtMs: now },
        tailMessages: [{
          id: '77777777-7777-4777-8777-777777777777', sessionId: startId, seq: 1, turnId: null,
          localId: null, createdAtMs: now, role: 'system', text: '开始执行任务 A', attachments: [],
        }],
        syncedSeq: 1, oldestLoadedSeq: 1, activeTasks: [], activeTasksTotal: 0,
        pendingPermissions: [], pendingReceipts: [], memoryRevision: 1,
        config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
        taskThread: { ...pendingStart, status: 'queued', launchState: 'started', version: 3 },
      },
    })
  })
  await page.route(`**/api/task-threads/${dismissId}/dismiss`, async (route) => {
    dismissed = true
    await route.fulfill({
      json: { taskThread: cancelled },
    })
  })
  await page.route(`**/api/task-threads/${dismissId}/bootstrap?*`, async (route) => {
    await route.fulfill({
      json: {
        session: { id: dismissId, title: pendingDismiss.title, createdAtMs: now, updatedAtMs: now },
        tailMessages: [], syncedSeq: 0, oldestLoadedSeq: 0, activeTasks: [], activeTasksTotal: 0,
        pendingPermissions: [], pendingReceipts: [], memoryRevision: 1,
        config: { routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
        taskThread: dismissed ? cancelled : pendingDismiss,
      },
    })
  })

  await openDot(page, gateway)
  expect(primarySessionId).not.toBe('')
  await expect(page.getByRole('button', { name: /^后台进行中/u })).toHaveCount(0)
  await expect(page.locator('.dot-header [data-pixel="working"]')).toHaveCount(0)

  const cardA = page.locator('.thread-anchor-card').filter({ hasText: '待启动任务 A' })
  await expect(cardA.locator('.thread-anchor-status')).toHaveText('待启动')
  await cardA.getByRole('button', { name: '模型', exact: true }).click()
  await cardA.getByRole('option', { name: 'gemini-4-neon', exact: true }).click()
  await expect(cardA.getByRole('button', { name: '模型', exact: true })).toContainText('gemini-4-neon')

  await cardA.getByRole('button', { name: '开始协作', exact: true }).click()
  await expect(pane(page)).toBeVisible()
  await expect(pane(page).getByText('开始执行任务 A')).toBeVisible()
  await pane(page).getByRole('button', { name: '返回主对话', exact: true }).click()

  const cardB = page.locator('.thread-anchor-card').filter({ hasText: '待取消任务 B' })
  await cardB.getByRole('button', { name: '打开子会话 待取消任务 B' }).click()
  await expect(pane(page).getByText('准备就绪 · 可调整模型，或直接发消息开始', { exact: true })).toBeVisible()
  await expect(pane(page).getByRole('button', { name: '开始协作', exact: true })).toBeEnabled()
  await pane(page).getByRole('button', { name: '返回主对话', exact: true }).click()
  await cardB.getByRole('button', { name: '取消', exact: true }).click()
  await expect(cardB).toContainText('已停止')
  await expect(cardB.getByRole('button', { name: '开始协作', exact: true })).toHaveCount(0)

  await cardB.getByRole('button', { name: '打开子会话 待取消任务 B' }).click()
  await expect(pane(page).getByText('该待启动子会话已取消')).toBeVisible()
  await expect(draft(pane(page))).toBeDisabled()
})

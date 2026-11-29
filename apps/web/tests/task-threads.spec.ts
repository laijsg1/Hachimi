import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { primaryMessageResponseSchema, taskThreadBootstrapSchema, taskThreadPrimaryBootstrapSchema, taskThreadSchema } from '@hachimi/protocol'
import { seedThreadHistory } from '../../../tools/hachimi-ctl/tests/support/seed-thread-history.ts'
import { openDot, test } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'
import { installVoiceStub } from './fixtures/voice.ts'
import type { VoiceStub } from './fixtures/voice.ts'

test.use({ projectFixtures: true, desktopEnabled: true, workerSlots: 2 })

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

async function switchThread(page: Page, title: string, mobile: boolean) {
  if (mobile && await pane(page).isVisible()) {
    await pane(page).locator('.task-title-capsule').click()
    await page.getByRole('dialog', { name: '切换对话' }).getByRole('button', { name: title, exact: true }).click()
  } else {
    await page.getByRole('navigation', { name: '活跃子会话' }).getByRole('button', { name: title, exact: true }).click()
  }
}

test('idle chrome, both creation paths, and one live anchor per thread', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  await expect(page.getByRole('navigation', { name: '活跃子会话' })).toHaveCount(0)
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
  if (info.project.use.isMobile) await page.getByRole('button', { name: '+ 新任务', exact: true }).click()
  else await page.keyboard.press('Control+Shift+k')
  const active = pane(page)
  await expect(active).toBeVisible()
  if (gateway.projectDirectory) {
    const dir = active.getByRole('button', { name: '📁 demo-repo', exact: true })
    await dir.click()
    await expect(dir).toHaveAttribute('aria-pressed', 'true')
  }
  const direct = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/task-threads' && r.request().method() === 'POST')
  await send(active, '路径 B 首条消息')
  const posted = await direct
  expect(posted.status()).toBe(200)
  expect(posted.request().postDataJSON().cwd).toBe(gateway.projectDirectory)
  const { taskThread } = await posted.json()
  const created = taskThreadSchema.parse(taskThread)
  await expect(active.getByText('路径 B 首条消息', { exact: true }).last()).toBeVisible()
  await active.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect(draft(primary)).toHaveValue('主会话未发出的草稿')
  const anchor = primary.locator('[data-message-id="' + created.anchorMessageId + '"]')
  await expect(anchor).toHaveCount(1)

  const primaryReply = await gateway.request('primary/messages', { method: 'POST', body: { localId: 'for-fork', text: '先在主线上讨论' } })
  const { message } = primaryMessageResponseSchema.parse(await primaryReply.json())
  const source = primary.locator('[data-message-id="' + message.id + '"]')
  await source.locator('.thread-bubble').focus()
  await expect(source.getByRole('button', { name: '转入子会话' })).toBeVisible()
  const fork = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/task-threads' && r.request().method() === 'POST')
  await source.getByRole('button', { name: '转入子会话' }).click()
  await expect(active.getByText('继承的来源对话')).toBeVisible()
  await active.getByRole('button', { name: '基于来源开始', exact: true }).click()
  const inherited = await fork
  expect(inherited.status()).toBe(200)
  expect(inherited.request().postDataJSON()).toMatchObject({ fromMessageId: message.id })
  const forked = taskThreadSchema.parse((await inherited.json()).taskThread)
  await expect(active).toBeVisible()
  await active.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect(primary.locator('[data-message-id="' + forked.anchorMessageId + '"]')).toHaveCount(1)
  const state = taskThreadPrimaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap?taskThreads=1')).json())
  expect(state.tailMessages.filter(({ taskThread }) => taskThread?.sessionId === created.sessionId)).toHaveLength(1)
  expect(state.tailMessages.filter(({ taskThread }) => taskThread?.sessionId === forked.sessionId)).toHaveLength(1)
  expect(sockets).toEqual([])
  await page.screenshot({ path: info.outputPath('primary-anchors.png') })
})

test('preserves separate drafts and message-relative scrolling through A → B → A', async ({ page, gateway }, info) => {
  await installVoiceStub(page)
  const a = await create(gateway, 'Alpha 会话')
  const b = await create(gateway, 'Beta 会话')
  seedThreadHistory(gateway.database, a.sessionId, 'Alpha', 75)
  seedThreadHistory(gateway.database, b.sessionId, 'Beta', 75)
  await openDot(page, gateway)
  await draft(page.getByRole('main')).fill('Primary draft')
  const mobile = Boolean(info.project.use.isMobile)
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
  await page.evaluate(() => (Reflect.get(window, 'voiceStub') as VoiceStub).result('迟到的口述'))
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

test('desktop widths, keyboard and pointer resize, Settings and Cloud Desktop lease coexist', async ({ page, gateway }, info) => {
  test.skip(Boolean(info.project.use.isMobile), 'Desktop layout')
  const thread = await create(gateway, '桌面布局')
  await openDot(page, gateway)
  await switchThread(page, thread.title, false)
  const active = pane(page)
  const width = async () => (await active.boundingBox())!.width
  await expect.poll(width).toBeCloseTo(639, 0)
  await active.getByRole('button', { name: '窄栏' }).click()
  await expect.poll(width).toBeCloseTo(419, 0)
  await active.getByRole('button', { name: '对开' }).click()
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
  const takeover = cloud.getByRole('button', { name: '接管操作' })
  await takeover.click()
  await expect(takeover).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => gateway.screen.connections.at(-1)?.updates ?? 0).toBeGreaterThan(0)
  const lease = gateway.screen.connections.at(-1)!
  const requestPaths: string[] = []
  page.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/api/desktop/')) requestPaths.push(new URL(r.url()).pathname) })
  for (const mode of ['窄栏', '对开', '专注铺满']) {
    await active.getByRole('button', { name: mode }).click()
    await expect(takeover).toHaveAttribute('aria-pressed', 'true')
    const settings = mode === '专注铺满' ? active.getByRole('button', { name: '设置与管理' })
      : page.getByRole('button', { name: /^Hachimi，设置与管理/ })
    await settings.click()
    await expect(page.getByRole('dialog', { name: '通用', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(settings).toBeFocused()
  }
  await expect(page.getByRole('main')).toHaveCount(0)
  await expect(active.getByRole('navigation', { name: '活跃子会话' })).toBeVisible()
  expect(await width() + (await cloud.boundingBox())!.width).toBeCloseTo(1280, 0)
  expect(gateway.screen.connections.at(-1)).toBe(lease)
  expect(lease.closed).toBe(false)
  expect(requestPaths).toEqual([])
  await page.screenshot({ path: info.outputPath('maximized-with-cloud.png') })
  await active.getByRole('button', { name: '返回主对话' }).click()
  await expect(pane(page)).toHaveCount(0)
  await expect(takeover).toHaveAttribute('aria-pressed', 'true')
})

test('959 uses a full view and 960 restores the split', async ({ page, gateway }, info) => {
  test.skip(Boolean(info.project.use.isMobile), 'Viewport boundary')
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

test('shows the three hottest threads and groups the remainder by repository', async ({ page, gateway }, info) => {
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
  const nav = page.getByRole('navigation', { name: '活跃子会话' })
  await expect(nav.getByRole('button')).toHaveCount(3)
  await nav.getByText('近期任务 (2)', { exact: true }).click()
  const menu = nav.getByRole('group', { name: '近期任务' })
  await expect(menu.getByRole('button')).toHaveCount(2)
  if (repo) {
    await expect(menu.getByRole('region', { name: 'demo-repo' })).toContainText(olderA.title)
    await expect(menu.getByRole('region', { name: 'another-repo' })).toContainText(olderB.title)
  }
  await page.screenshot({ path: info.outputPath('recent-tasks.png') })
  await menu.getByRole('button', { name: olderA.title, exact: true }).click()
  await expect(pane(page)).toBeVisible()
  await expect(menu).not.toBeVisible()
})

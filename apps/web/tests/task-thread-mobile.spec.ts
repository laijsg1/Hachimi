import { expect } from '@playwright/test'
import type { Locator } from '@playwright/test'
import { taskThreadBootstrapSchema, taskThreadSchema } from '@hachimi/protocol'
import { ageThread, seedThreadHistory } from '../../../tools/hachimi-ctl/tests/support/seed-thread-history.ts'
import { openDot, test } from './fixtures/isolated-gateway.ts'
import { mockThreadNative, tapNotification } from './fixtures/thread-native.ts'

test.use({ scenario: 'browser-timeline', workerSlots: 2 })

function gesture(target: Locator, dx: number, dy = 0, cancel = false, startX?: number) {
  return target.evaluate((element, { dx, dy, cancel, startX }) => {
    const rect = element.getBoundingClientRect()
    const x0 = startX ?? 18
    const top = Math.round(rect.top) + 10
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
    dispatch('touchstart', x0, top)
    const accepted = dispatch('touchmove', x0 + dx, top + dy)
    dispatch(cancel ? 'touchcancel' : 'touchend', x0 + dx, top + dy)
    return accepted
  }, { dx, dy, cancel, startX })
}

test('iPhone full screen, edge back and keyboard safe layout, with archived cold and warm notification navigation', async ({ page, gateway }, info) => {
  test.skip(!info.project.use.isMobile, 'iPhone layout')
  const created = await gateway.request('task-threads', {
    method: 'POST', body: { localId: 'old', text: '拒绝确认测试', title: '旧任务' },
  })
  expect(created.status).toBe(200)
  const old = taskThreadSchema.parse((await created.json()).taskThread)
  const oldRoute = 'task-threads/' + old.sessionId + '/bootstrap'
  let permissionId: string | undefined
  await expect.poll(async () => {
    const state = taskThreadBootstrapSchema.parse(await (await gateway.request(oldRoute)).json())
    permissionId = state.pendingPermissions[0]?.id
    return permissionId
  }, { timeout: 12_000 }).toBeDefined()
  const resolved = await gateway.request('permissions/' + permissionId + '/resolve', {
    method: 'POST', body: { outcome: 'selected', optionId: 'opaque-reject' },
  })
  expect(resolved.status).toBe(200)
  let turnId: string | null = null
  await expect.poll(async () => {
    const state = taskThreadBootstrapSchema.parse(await (await gateway.request(oldRoute)).json())
    const last = state.tailMessages.at(-1)
    turnId = last?.turnId ?? null
    return last?.text
  }).toBe('已拒绝，未执行操作。')
  ageThread(gateway.database, old.sessionId)
  const notification = { id: 'cold', data: { body: {
    kind: 'done', sessionId: old.sessionId, taskSessionId: old.sessionId, turnId,
  } } }
  const current = await gateway.request('task-threads', {
    method: 'POST', body: { localId: 'new', text: '查看输出', title: '当前任务' },
  })
  const fresh = taskThreadSchema.parse((await current.json()).taskThread)
  seedThreadHistory(gateway.database, fresh.sessionId, '当前任务', 6)
  await mockThreadNative(page, notification)
  await openDot(page, gateway)
  const primary = page.getByRole('main')
  const composer = primary.getByRole('textbox', { name: '任务', exact: true })
  await composer.fill('主线草稿')
  await expect(page.getByRole('navigation', { name: '活跃子会话' })).toHaveCount(0)
  await primary.getByRole('button', { name: '打开子会话 ' + old.title }).click()
  const thread = page.getByRole('region', { name: '子会话', exact: true })
  await expect(thread.getByText('已拒绝，未执行操作。', { exact: true })).toBeVisible()
  const capsule = thread.locator('.task-title-capsule')
  await capsule.click()
  const sheet = page.getByRole('dialog', { name: '切换对话' })
  await expect(sheet.getByRole('button', { name: '🏠 唯一主对话' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(capsule).toBeFocused()
  await capsule.click()
  await sheet.getByRole('button', { name: fresh.title, exact: true }).click()
  await expect(thread).toHaveJSProperty('clientWidth', 390)
  await expect(thread).toHaveJSProperty('clientHeight', 844)
  expect(await thread.evaluate((element) => element.scrollWidth)).toBe(390)
  await expect(primary).toHaveCount(0)
  const paintedPane = () => page.evaluate(() => [30, innerHeight - 34].map((y) =>
    document.elementFromPoint(innerWidth / 2, y)?.closest('#task-thread-pane')?.id))
  await expect.poll(paintedPane).toEqual(['task-thread-pane', 'task-thread-pane'])
  const input = thread.getByRole('textbox', { name: '任务', exact: true })
  await input.fill('子会话草稿')
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('test-native-keyboard', { detail: 280 })))
  await expect(thread).toHaveJSProperty('clientHeight', 564)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('test-native-keyboard', { detail: 0 })))
  await expect(thread).toHaveJSProperty('clientHeight', 844)
  const code = thread.locator('pre').last()
  await expect(code).toBeVisible()
  const codeScroller = code.evaluate((element) => element.scrollWidth > element.clientWidth || element.parentElement!.scrollWidth > element.parentElement!.clientWidth)
  expect(await codeScroller).toBe(true)
  expect(await gesture(code, 165)).toBe(false)
  expect(await gesture(thread.locator('.dot-scroll'), 20, 100)).toBe(false)
  expect(await gesture(thread.locator('.dot-scroll'), 165, 2, true)).toBe(true)
  await expect(input).toHaveValue('子会话草稿')
  await page.screenshot({ path: info.outputPath('iphone-thread.png'), animations: 'disabled' })
  expect(await gesture(thread.locator('.dot-scroll'), 165, 2)).toBe(true)
  await expect(composer).toHaveValue('主线草稿')
  await expect(page.locator('.header-threads')).toHaveCount(0)
  expect(await gesture(primary.locator('.dot-scroll'), -165, 2, false, 240)).toBe(true)
  const drawer = page.getByRole('dialog', { name: '任务与子会话' })
  await expect(drawer.getByRole('button', { name: '关闭', exact: true })).not.toBeFocused()
  await drawer.getByRole('button', { name: '查看 ' + fresh.title, exact: true })
    .or(drawer.getByRole('button', { name: fresh.title, exact: true })).first().click()
  await expect(input).toHaveValue('子会话草稿')

  await page.reload()
  await expect(thread.getByText('已拒绝，未执行操作。', { exact: true })).toBeVisible()
  await expect(thread.locator('[data-reply-turn="' + turnId + '"]')).toBeFocused()
  await thread.getByRole('button', { name: '返回主对话' }).click()
  await tapNotification(page, { ...notification, id: 'duplicate-warm' })
  await expect(primary).toBeVisible()
  const permissions: string[] = []
  page.on('request', (request) => { if (request.url().includes('/resolve')) permissions.push(request.url()) })
  await tapNotification(page, { id: 'resolved', data: { body: {
    sessionId: old.sessionId, taskSessionId: old.sessionId, permissionId,
  } } })
  await expect(thread.getByText('已拒绝，未执行操作。', { exact: true })).toBeVisible()
  expect(permissions).toEqual([])
  await page.screenshot({ path: info.outputPath('iphone-archived-notification.png') })
})

test.describe('iPhone 后台任务抽屉与居中顶栏', () => {
  test.use({ desktopEnabled: true })

  test('顶栏居中且隐藏云电脑入口，正文区域左滑打开抽屉，抽屉内可打开云电脑', async ({ page, gateway }, info) => {
    test.skip(!info.project.use.isMobile || info.project.use.browserName === 'webkit', 'Chromium iPhone touch input')
    await page.setViewportSize({ width: 360, height: 800 })
    await openDot(page, gateway)
    const identity = page.getByRole('button', { name: /^Hachimi，设置与管理/u })
    await expect(page.locator('.dot-header').getByRole('button', { name: '云电脑' })).toHaveCount(0)
    await expect(page.locator('.header-threads')).toHaveCount(0)
    const initialBrand = await identity.boundingBox()
    expect(Math.abs((initialBrand!.x + initialBrand!.width / 2) - 180)).toBeLessThanOrEqual(2)

    const input = page.getByRole('textbox', { name: '任务' })
    await input.fill('流式调研')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await gateway.waitForGate('stream-first', 12_000)
    const taskEntry = page.getByRole('button', { name: '后台进行中', exact: true })
    await expect(taskEntry).toBeVisible()
    await expect(taskEntry).toContainText('1')
    await expect(taskEntry).not.toContainText('后台进行中')
    const [brand, tasks] = await Promise.all([identity.boundingBox(), taskEntry.boundingBox()])
    expect(Math.abs((brand!.x + brand!.width / 2) - 180)).toBeLessThanOrEqual(2)
    expect(brand!.x + brand!.width).toBeLessThanOrEqual(tasks!.x)
    expect(tasks!.x + tasks!.width).toBeLessThan(360)
    await expect(page.locator('.task-capsule')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('iphone-compact-task-entry.png') })

    const cdp = await page.context().newCDPSession(page)
    async function swipe(x: number, y: number, dx: number, dy = 0) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      for (const fraction of [0.25, 0.5, 0.75, 1]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * fraction, y: y + dy * fraction }] })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }

    const drawer = page.getByRole('dialog', { name: '任务与子会话' })
    // 垂直滚动、顶栏、底栏与打开弹窗时均不触发右抽屉
    await swipe(200, 320, -16, 130)
    await expect(drawer).toHaveCount(0)
    await swipe(200, 20, -140)
    await expect(drawer).toHaveCount(0)
    await swipe(200, 760, -140)
    await expect(drawer).toHaveCount(0)
    await identity.click()
    const settingsDialog = page.getByRole('dialog', { name: '通用', exact: true })
    await expect(settingsDialog.getByRole('button', { name: '打开云电脑', exact: true })).toBeVisible()
    await swipe(220, 420, -160)
    await expect(drawer).toHaveCount(0)
    await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click()

    // 正文区域任意水平位置左滑即可打开右侧抽屉
    await swipe(200, 320, -140)
    await expect(drawer.getByRole('region', { name: '流式调研', exact: true })).toBeVisible()
    await expect(drawer.getByRole('button', { name: '关闭', exact: true })).not.toBeFocused()
    const drawerDesktop = drawer.getByRole('button', { name: '云电脑', exact: true })
    await expect(drawerDesktop).toBeVisible()
    await expect(drawer).toHaveCSS('transform', 'none')
    await expect.poll(() => drawer.evaluate((node) => Math.round(node.getBoundingClientRect().right))).toBe(360)
    await page.screenshot({ path: info.outputPath('iphone-drawer-after-swipe.png') })
    const heading = await drawer.getByRole('heading', { name: '任务与子会话' }).boundingBox()
    await swipe(heading!.x + 4, heading!.y + heading!.height / 2, 165)
    await expect(drawer).toHaveCount(0)
    await expect(taskEntry).toHaveAttribute('aria-expanded', 'false')
    await page.screenshot({ path: info.outputPath('iphone-drawer-swipe-closed.png') })

    // 从右侧抽屉内打开云电脑并正常释放控制权闭环
    await swipe(200, 320, -140)
    await drawerDesktop.click()
    await expect(drawer).toHaveCount(0)
    await expect(page.getByRole('dialog', { name: '云电脑', exact: true })).toBeVisible()
  })
})

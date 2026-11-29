import { expect } from '@playwright/test'
import type { Locator } from '@playwright/test'
import { taskThreadBootstrapSchema, taskThreadSchema } from '@hachimi/protocol'
import { ageThread, seedThreadHistory } from '../../../tools/hachimi-ctl/tests/support/seed-thread-history.ts'
import { openDot, test } from './fixtures/isolated-gateway.ts'
import { mockThreadNative, tapNotification } from './fixtures/thread-native.ts'

test.use({ scenario: 'browser-timeline', workerSlots: 2 })

function gesture(target: Locator, dx: number, dy = 0, cancel = false) {
  return target.evaluate((element, { dx, dy, cancel }) => {
    const top = Math.round(element.getBoundingClientRect().top) + 10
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
    dispatch('touchstart', 18, top)
    const accepted = dispatch('touchmove', 18 + dx, top + dy)
    dispatch(cancel ? 'touchcancel' : 'touchend', 18 + dx, top + dy)
    return accepted
  }, { dx, dy, cancel })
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
  }).toBeDefined()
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
  const activeFresh = page.getByRole('region', { name: '后台进行中' }).getByRole('button', { name: '查看 ' + fresh.title, exact: true })
  if (await activeFresh.isVisible().catch(() => false)) {
    await activeFresh.click()
  } else {
    const activeBar = page.getByRole('region', { name: '后台进行中' })
    if (await activeBar.isVisible().catch(() => false)) {
      await activeBar.getByRole('button', { name: /^查看全部 /u }).click()
    } else {
      await page.getByRole('button', { name: /^任务与子会话/u }).click()
    }
    const drawer = page.getByRole('dialog', { name: '任务与子会话' })
    const viewBtn = drawer.getByRole('button', { name: '查看 ' + fresh.title, exact: true })
    if (await viewBtn.isVisible().catch(() => false)) await viewBtn.click()
    else await drawer.getByRole('button', { name: fresh.title, exact: true }).click()
  }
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

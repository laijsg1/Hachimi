import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { primaryBootstrapSchema, taskThreadBootstrapSchema, taskThreadSchema } from '@hachimi/protocol'
import { seedHistory } from '../../../tools/hachimi-ctl/tests/support/seed-history.ts'
import { seedThreadHistory } from '../../../tools/hachimi-ctl/tests/support/seed-thread-history.ts'
import { openDot, test } from './fixtures/isolated-gateway.ts'
import { mockThreadNative } from './fixtures/thread-native.ts'

test.use({ routerEnabled: true, scenario: 'router-coordination', workerSlots: 2 })

type ScrollMetrics = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  distanceFromBottom: number
}

const tallAssistantText = Array.from({ length: 42 }, (_, index) =>
  `第 ${index + 1} 段长回复内容：用于验证主对话存在超过一千五百像素的跨屏多段助手消息时，点击或轻触气泡底部区域、键盘弹出收起以及新消息流式输出都能稳定保持在对话底部而不会意外向上跳动。`,
).join('\n\n')

async function installVisibilityStub(page: Page) {
  await page.addInitScript(() => {
    let visibility: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    Object.assign(window, {
      __setVisibility: (state: DocumentVisibilityState) => {
        visibility = state
        document.dispatchEvent(new Event('visibilitychange'))
      },
    })
  })
}

async function setVisibility(page: Page, state: DocumentVisibilityState) {
  await page.evaluate((next) => {
    const host = window as Window & { __setVisibility?: (value: DocumentVisibilityState) => void }
    host.__setVisibility?.(next)
  }, state)
}

async function seedRecentPrimaryHistory(
  page: Page,
  gateway: { database: string; request: (path: string) => Promise<Response> },
  count: number,
  tallLast: boolean,
) {
  const initial = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  seedHistory(gateway.database, initial.session.id, count)
  await page.route('**/api/primary/bootstrap?*', async (route) => {
    const response = await route.fetch()
    const state = primaryBootstrapSchema.parse(await response.json())
    const recentBase = Date.now() - 40_000
    const tailMessages = state.tailMessages.map((message, index) => {
      if (message.seq > count) return message
      return {
        ...message,
        createdAtMs: recentBase + index * 100,
        ...(tallLast && message.seq === count ? { role: 'assistant' as const, text: tallAssistantText } : {}),
      }
    })
    await route.fulfill({ response, json: { ...state, tailMessages } })
  })
  return initial.session.id
}

async function getScrollMetrics(scroller: Locator): Promise<ScrollMetrics> {
  return scroller.evaluate((element) => ({
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    distanceFromBottom: element.scrollHeight - element.scrollTop - element.clientHeight,
  }))
}

async function expectAtBottom(scroller: Locator, scrollBottomButton: Locator) {
  await expect.poll(async () => (await getScrollMetrics(scroller)).distanceFromBottom).toBeLessThan(88)
  await expect(scrollBottomButton).toHaveCount(0)
}

async function expectLatestBottomVisible(scroller: Locator, item: Locator) {
  await expect.poll(async () => {
    const [scrollBox, itemBox] = await Promise.all([scroller.boundingBox(), item.boundingBox()])
    if (!scrollBox || !itemBox) return false
    return itemBox.y + itemBox.height >= scrollBox.y - 2
      && itemBox.y + itemBox.height <= scrollBox.y + scrollBox.height + 4
  }).toBe(true)
}

async function shrinkViewport(page: Page, isMobile: boolean, keyboardHeight = 280, desktopHeight = 460) {
  if (isMobile) {
    await page.evaluate((height) => {
      window.dispatchEvent(new CustomEvent('test-native-keyboard', { detail: height }))
    }, keyboardHeight)
    await expect(page.locator('.dot-shell')).toHaveJSProperty('clientHeight', 844 - keyboardHeight)
    return
  }
  await page.setViewportSize({ width: 1280, height: desktopHeight })
  await expect(page.locator('.dot-shell')).toHaveJSProperty('clientHeight', desktopHeight)
}

async function restoreViewport(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('test-native-keyboard', { detail: 0 }))
    })
    await expect(page.locator('.dot-shell')).toHaveJSProperty('clientHeight', 844)
    return
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(page.locator('.dot-shell')).toHaveJSProperty('clientHeight', 800)
}

test('主对话在超长气泡点击、视口与键盘缩放及流式新回复下保持置底稳定', async ({ page, gateway }, info) => {
  const isMobile = Boolean(info.project.use.isMobile)
  if (isMobile) await mockThreadNative(page)
  await seedRecentPrimaryHistory(page, gateway, 31, true)
  await openDot(page, gateway)

  const primary = page.getByRole('main')
  const scroller = primary.locator('.dot-scroll')
  const items = primary.getByRole('list', { name: '消息' }).locator(':scope > li')
  const scrollBottomButton = primary.getByRole('button', { name: '滚动到底部' })

  await expect(items).toHaveCount(31)
  const tallBubble = items.last().locator('.thread-bubble')
  await expect.poll(async () => (await tallBubble.boundingBox())?.height ?? 0).toBeGreaterThan(1500)
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())

  // 点击/轻触超长气泡接近底部的可见区域时不应导致视口向上跳动
  const [scrollBox, bubbleBox] = await Promise.all([scroller.boundingBox(), tallBubble.boundingBox()])
  expect(scrollBox).toBeTruthy()
  expect(bubbleBox).toBeTruthy()
  const tapX = Math.round(bubbleBox!.x + bubbleBox!.width / 2)
  const tapY = Math.round(Math.min(bubbleBox!.y + bubbleBox!.height - 18, scrollBox!.y + scrollBox!.height - 18))
  const scrollTopBeforeTap = (await getScrollMetrics(scroller)).scrollTop
  if (info.project.use.hasTouch) await page.touchscreen.tap(tapX, tapY)
  else await page.mouse.click(tapX, tapY)
  await expect(tallBubble).toBeFocused()
  expect((await getScrollMetrics(scroller)).scrollTop).toBeGreaterThanOrEqual(scrollTopBeforeTap - 2)
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())

  // 视口/键盘高度收缩与恢复期间保持置底
  await shrinkViewport(page, isMobile, 300, 420)
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())
  await restoreViewport(page, isMobile)
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())

  // 通过输入框发送真实消息并经过 fake CLI 流式预览与最终回复，全程保持置底
  const composer = primary.getByRole('textbox', { name: '任务', exact: true })
  await composer.fill('第二条请求')
  await primary.getByRole('button', { name: '发送', exact: true }).click()
  await expect(items.filter({ hasText: '第二条请求' })).toHaveCount(1)
  await expectAtBottom(scroller, scrollBottomButton)

  await gateway.waitForGate('router-second-preview', 12_000)
  const preview = primary.getByRole('status', { name: '助手正在回复' })
  await expect(preview).toHaveText('预览已经送达')
  await expectAtBottom(scroller, scrollBottomButton)

  await gateway.release('router-second-preview')
  await expect(preview).toHaveCount(0)
  await expect(items.last()).toContainText('预览已经送达，这就是最终答复。')
  await expect(items.filter({ hasText: '第二条请求' })).toHaveCount(1)
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())
})

test('子会话里接近气泡宽度的表格不会反复换行、带动消息上下跳动', async ({ page, gateway, isMobile }) => {
  const tag = crypto.randomUUID().slice(0, 8)
  const title = '表格排版 ' + tag
  const created = await gateway.request('task-threads', {
    method: 'POST', body: { localId: crypto.randomUUID(), text: title, title },
  })
  const thread = taskThreadSchema.parse((await created.json()).taskThread)
  seedThreadHistory(gateway.database, thread.sessionId, title, 30)
  // 首列压缩时能放进气泡，恢复原宽时又超出气泡。移动端还会遇到长表头换行。
  const table = isMobile
    ? '| ' + '检查项目'.repeat(6) + ' | 状态 |\n| --- | --- |\n| 记录 | 完成 |'
    : '| 项目 | 说明 | 状态 |\n| --- | --- | --- |\n| ' + '检查项目'.repeat(5) + ' | ' + '核对明细'.repeat(6) + ' | 已经完成所有检查项目 |'
  await page.route(`**/api/task-threads/${thread.sessionId}/bootstrap*`, async (route) => {
    const response = await route.fetch()
    const state = taskThreadBootstrapSchema.parse(await response.json())
    const tailMessages = state.tailMessages.map((message) =>
      message.id === thread.sessionId + '-history-28' ? { ...message, text: table } : message)
    await route.fulfill({ response, json: { ...state, tailMessages } })
  })
  await openDot(page, gateway)
  await page.getByRole('button', { name: '打开子会话 ' + title }).click()
  const pane = page.getByRole('region', { name: '子会话', exact: true })
  if (!isMobile) await pane.getByRole('button', { name: '铺满' }).click()
  const wrap = pane.locator('.dot-markdown-table-wrap')
  await expect(wrap).toBeVisible()
  const scroller = pane.locator('.dot-scroll')
  if (!isMobile) {
    await scroller.hover()
    await page.mouse.wheel(0, -320)
    await expect(pane.getByRole('button', { name: '滚动到底部' })).toBeVisible()
  }
  const before = await getScrollMetrics(scroller)
  const input = pane.getByRole('textbox', { name: '任务', exact: true })
  await input.click()
  await input.pressSequentially(tag)
  const heights = await wrap.evaluate(async (el) => {
    const frames = new Set<number>()
    for (let i = 0; i < 12; i++) {
      await new Promise(requestAnimationFrame)
      frames.add(el.clientHeight)
    }
    return [...frames]
  })
  expect(heights).toHaveLength(1)
  if (!isMobile) expect((await getScrollMetrics(scroller)).scrollTop).toBe(before.scrollTop)
})

test('从设置应用抽屉、子会话及后台切回前台返回主对话时保持置底到最新消息', async ({ page, gateway }, info) => {
  const isMobile = Boolean(info.project.use.isMobile)
  await installVisibilityStub(page)
  if (isMobile) await mockThreadNative(page)
  await page.route('**/api/apps/composio', (route) => route.fulfill({
    json: {
      configured: false,
      catalogUnlocked: false,
      managedBroker: false,
      firstToolkit: 'gmail',
      accounts: [],
      budget: { bytes: 0, limit: 65536 },
    },
  }))
  await seedRecentPrimaryHistory(page, gateway, 31, true)
  await openDot(page, gateway)

  const primary = page.getByRole('main')
  const scroller = primary.locator('.dot-scroll')
  const items = primary.getByRole('list', { name: '消息' }).locator(':scope > li')
  const scrollBottomButton = primary.getByRole('button', { name: '滚动到底部' })
  await expect(items).toHaveCount(31)
  await expectAtBottom(scroller, scrollBottomButton)

  // 1. 打开设置 -> 应用，聚焦搜索框并模拟键盘收缩；覆盖期间主对话收到新消息，关闭设置后仍停在最新底部
  await page.getByRole('button', { name: /^Hachimi，设置与管理/u }).click()
  await page.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '应用', exact: true }).click()
  const appsDialog = page.getByRole('dialog', { name: '应用', exact: true })
  const searchBox = appsDialog.getByRole('searchbox', { name: '搜索应用' })
  await expect(searchBox).toBeVisible()
  await searchBox.click()
  await searchBox.fill('github')
  await shrinkViewport(page, isMobile, 280, 480)

  const coveredSend = await gateway.request('primary/messages', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '第一条请求' },
  })
  expect(coveredSend.status).toBe(200)
  await gateway.waitForGate('router-first-held', 12_000)
  await gateway.release('router-first-held')
  await expect.poll(async () => {
    const state = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
    return state.tailMessages.some(({ text }) => text === '第一条回复')
  }).toBe(true)

  await appsDialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(appsDialog).toHaveCount(0)
  await expect(items.filter({ hasText: '第一条请求' })).toHaveCount(1)
  await expect(items.last()).toContainText('第一条回复')
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())
  await restoreViewport(page, isMobile)
  await expectAtBottom(scroller, scrollBottomButton)

  // 2. 打开子会话，在子会话交互并收缩视口且主线收到新消息，返回主对话后仍保持在最新消息底部
  const created = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '子会话滚动验证', title: '子会话滚动测试' },
  })
  expect(created.status).toBe(200)
  const thread = taskThreadSchema.parse((await created.json()).taskThread)
  seedThreadHistory(gateway.database, thread.sessionId, '子会话', 30)

  const anchor = primary.getByRole('button', { name: '打开子会话 ' + thread.title })
  await expect(anchor).toBeVisible()
  await expectAtBottom(scroller, scrollBottomButton)

  // 打开并关闭任务与子会话抽屉后仍保持在底部
  const taskTrigger = page.getByRole('button', { name: /^后台进行中|^任务与子会话/u }).first()
  if (await taskTrigger.isVisible()) {
    await taskTrigger.click()
    const taskDrawer = page.getByRole('dialog', { name: '任务与子会话' })
    await expect(taskDrawer).toBeVisible()
    await taskDrawer.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(taskDrawer).toHaveCount(0)
    await expectAtBottom(scroller, scrollBottomButton)
  }

  await anchor.click()

  const pane = page.getByRole('region', { name: '子会话', exact: true })
  await expect(pane).toBeVisible()
  if (!isMobile) {
    await pane.getByRole('button', { name: '铺满', exact: true }).click()
  }
  await expect(pane.getByText('子会话 滚动记录 30', { exact: true })).toBeVisible()

  const threadScroller = pane.locator('.dot-scroll')
  const threadScrollBottom = pane.getByRole('button', { name: '滚动到底部' })
  await expectAtBottom(threadScroller, threadScrollBottom)
  await shrinkViewport(page, isMobile, 280, 480)
  await expectAtBottom(threadScroller, threadScrollBottom)

  const threadComposer = pane.getByRole('textbox', { name: '任务', exact: true })
  await threadComposer.fill('子会话内追问')
  await pane.getByRole('button', { name: '发送', exact: true }).click()
  await expect(pane.getByRole('list', { name: '消息' }).getByText('子会话内追问', { exact: true })).toBeVisible()
  await expectAtBottom(threadScroller, threadScrollBottom)

  const whileInThread = await gateway.request('primary/messages', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '合并本批的第一条' },
  })
  expect(whileInThread.status).toBe(200)
  await gateway.waitForGate('router-batch-held', 12_000)
  await gateway.release('router-batch-held')
  await expect.poll(async () => {
    const state = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
    return state.tailMessages.some(({ text }) => text === '这三条合起来只有一条答复。')
  }).toBe(true)

  await restoreViewport(page, isMobile)
  await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect(pane).toHaveCount(0)
  await expect(items.filter({ hasText: '合并本批的第一条' })).toHaveCount(1)
  await expect(items.last()).toContainText('这三条合起来只有一条答复。')
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())

  // 3. 模拟切到后台（visibilitychange: hidden -> 收到新消息 -> visible），仍保持置底
  await setVisibility(page, 'hidden')
  const backgroundSend = await gateway.request('primary/messages', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '第二条请求' },
  })
  expect(backgroundSend.status).toBe(200)
  await gateway.waitForGate('router-second-preview', 12_000)
  await gateway.release('router-second-preview')
  await expect.poll(async () => {
    const state = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
    return state.tailMessages.some(({ text }) => text === '预览已经送达，这就是最终答复。')
  }).toBe(true)

  await setVisibility(page, 'visible')
  await expect(items.filter({ hasText: '第二条请求' })).toHaveCount(1)
  await expect(items.last()).toContainText('预览已经送达，这就是最终答复。')
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())
})

test('主动上滚查看历史时保持位置且不因可见性切换跳底，发送新消息后跳回底部', async ({ page, gateway }) => {
  await installVisibilityStub(page)
  await seedRecentPrimaryHistory(page, gateway, 35, true)
  await openDot(page, gateway)

  const primary = page.getByRole('main')
  const scroller = primary.locator('.dot-scroll')
  const items = primary.getByRole('list', { name: '消息' }).locator(':scope > li')
  const scrollBottomButton = primary.getByRole('button', { name: '滚动到底部' })

  await expect(items).toHaveCount(35)
  await expectAtBottom(scroller, scrollBottomButton)

  await scroller.evaluate((element) => { element.scrollTop = 0 })
  await expect(scrollBottomButton).toBeVisible()
  await expect.poll(async () => (await getScrollMetrics(scroller)).scrollTop).toBeLessThan(20)
  await expect(items.first()).toBeInViewport()

  // 触发 visibilitychange 时尊重用户已上滚状态，不强制拉回底部
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible')
  await expect(scrollBottomButton).toBeVisible()
  expect((await getScrollMetrics(scroller)).scrollTop).toBeLessThan(20)
  await expect(items.first()).toBeInViewport()

  // 通过输入框发送新消息后主动跳回底部并展示流式与最终回复
  const composer = primary.getByRole('textbox', { name: '任务', exact: true })
  await composer.fill('第二条请求')
  await primary.getByRole('button', { name: '发送', exact: true }).click()

  await expect(scrollBottomButton).toHaveCount(0)
  await expect(items.filter({ hasText: '第二条请求' })).toHaveCount(1)
  await expectAtBottom(scroller, scrollBottomButton)

  await gateway.waitForGate('router-second-preview', 12_000)
  const preview = primary.getByRole('status', { name: '助手正在回复' })
  await expect(preview).toHaveText('预览已经送达')
  await expectAtBottom(scroller, scrollBottomButton)

  await gateway.release('router-second-preview')
  await expect(preview).toHaveCount(0)
  await expect(items.last()).toContainText('预览已经送达，这就是最终答复。')
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())
})

test('iOS 键盘收放与流式回复期触发 WebKit 回退偏移时立即钉回底部，移动端发送后自动收起键盘', async ({ page, gateway }, info) => {
  const isMobile = Boolean(info.project.use.isMobile)
  if (isMobile) await mockThreadNative(page)
  await seedRecentPrimaryHistory(page, gateway, 40, true)
  await openDot(page, gateway)

  const primary = page.getByRole('main')
  const scroller = primary.locator('.dot-scroll')
  const items = primary.getByRole('list', { name: '消息' }).locator(':scope > li')
  const scrollBottomButton = primary.getByRole('button', { name: '滚动到底部' })
  await expect(items).toHaveCount(40)
  await expectAtBottom(scroller, scrollBottomButton)

  const composer = primary.getByRole('textbox', { name: '任务', exact: true })
  await composer.click()
  if (isMobile) {
    // 模拟 iOS 键盘弹出后、ResizeObserver 之前 WebKit 将 scrollTop 倒退 270px 并先触发 scroll 事件的真实时序
    await page.evaluate(() => {
      const scrollerEl = document.querySelector<HTMLElement>('.dot-scroll')!
      window.dispatchEvent(new CustomEvent('test-native-keyboard', { detail: 336 }))
      // 同步在布局变化完成但 ResizeObserver 尚未回调前模拟 WebKit 倒退 270px
      const check = () => {
        if (scrollerEl.clientHeight < 600) {
          scrollerEl.scrollTop = Math.max(0, scrollerEl.scrollHeight - scrollerEl.clientHeight - 270)
          scrollerEl.dispatchEvent(new Event('scroll'))
        } else {
          queueMicrotask(check)
        }
      }
      queueMicrotask(check)
    })
    await expect(page.locator('.dot-shell')).toHaveJSProperty('clientHeight', 844 - 336)
    await expectAtBottom(scroller, scrollBottomButton)
  }

  // 多行输入并发送：移动端自动失焦以收起键盘，桌面端保持聚焦；全过程不掉底
  await composer.fill('请核对这段访谈的原始出处\n补充说明行')
  await primary.getByRole('button', { name: '发送', exact: true }).click()
  await expect(items.filter({ hasText: '请核对这段访谈的原始出处' })).toHaveCount(1)
  if (isMobile) {
    await expect(composer).not.toBeFocused()
    // 模拟键盘收起瞬间 WebKit 同步触发 -270px 偏移的 scroll 事件
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('test-native-keyboard', { detail: 0 }))
    })
    await expect(page.locator('.dot-shell')).toHaveJSProperty('clientHeight', 844)
    await expectAtBottom(scroller, scrollBottomButton)
  } else {
    await expect(composer).toBeFocused()
  }

  // 等待长流式预览送达期间持续保持置底，且不因 Markdown 占位塌陷或 WebKit 回退卡在旧消息
  await gateway.waitForGate('interview-opening', 12_000)
  const preview = primary.getByRole('status', { name: '助手正在回复' })
  await expect(preview).toContainText('David Senra')
  await expectAtBottom(scroller, scrollBottomButton)

  // 释放流式闸门，等待完整助手消息落库后依然停在最新底部
  await gateway.release('interview-opening')
  await expect(preview).toHaveCount(0)
  await expect(items.filter({ hasText: 'David Senra' })).toHaveCount(1)
  await expectAtBottom(scroller, scrollBottomButton)
  await expectLatestBottomVisible(scroller, items.last())
})

import { expect } from '@playwright/test'
import { primaryBootstrapSchema } from '@hachimi/protocol'
import type { MessageV2 } from '@hachimi/protocol'
import { expectPairingOnly, navigate, openDot, test } from './fixtures/isolated-gateway.ts'

const conversation: Pick<MessageV2, 'role' | 'text' | 'kind'>[] = [
  { role: 'user', text: '周末想带相机出门走走，帮我安排一个轻松的下午。' },
  { role: 'assistant', kind: 'receipt', text: '好的，我先帮你安排一下。' },
  { role: 'assistant', text: '可以从河边开始。下午三点左右，沿步道慢慢走，把第一段时间留给看光线和选取景点。' },
  { role: 'assistant', text: '等太阳低一些，再走到桥的另一侧。这个角度能同时收进桥身和水面的倒影，坐着等一会儿也值得。' },
  { role: 'user', text: '如果下雨呢？我还想找个安静的地方读书。' },
  { role: 'assistant', text: '那就把书店放在前面。找一个靠窗的位置，带上正在读的那本书。雨小了再去河边，湿路面和窗上的雨滴都很适合拍照。' },
  { role: 'assistant', text: '包里装书、相机和一把小伞就够了。' },
]

test('长期时间线保持气泡分组、行内操作和独立的单行输入栏', async ({ page, gateway }, info) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.route('**/api/primary/bootstrap?*', async (route) => {
    const response = await route.fetch()
    const state = primaryBootstrapSchema.parse(await response.json())
    const start = Date.now() - 15 * 60_000
    const tailMessages = conversation.map((entry, index) => ({
      ...entry, id: 'layout-' + index, localId: null, sessionId: state.session.id, turnId: null, seq: index + 1,
      attachments: [], createdAtMs: start + index * 1000 + (index >= 4 ? 12 * 60_000 : 0),
    }))
    const option = (configId: string, value: string) => ({
      configId, currentValue: value, options: [{ value, name: value }],
    })
    await route.fulfill({ response, json: {
      ...state, tailMessages, oldestLoadedSeq: 1, syncedSeq: tailMessages.length,
      config: { ...state.config, modelConfig: option('model', 'gemini-4-hydrogen'), thoughtLevelConfig: option('thoughtLevel', 'medium') },
    } })
  })
  await openDot(page, gateway)
  const rows = page.getByRole('list', { name: '消息' }).locator(':scope > li')
  await expect(rows).toHaveCount(conversation.length)
  await expect(rows.last()).toContainText(conversation.at(-1)!.text)
  await expect(rows.locator('time')).toHaveCount(2)
  const assistant = rows.nth(2).locator('.thread-bubble')
  await expect(assistant).toHaveCSS('border-bottom-left-radius', '7px')
  await expect(rows.nth(3).locator('.thread-bubble')).toHaveCSS('border-top-left-radius', '7px')
  await expect(rows.nth(1).getByRole('button')).toHaveCount(0)
  const column = await rows.first().boundingBox()
  const receipt = await rows.nth(1).locator('.thread-bubble').boundingBox()
  expect(receipt?.x).toBe(column?.x)
  const line = await page.locator('.composer-line').boundingBox()
  expect(line?.height).toBe(46)
  expect(line!.y + line!.height).toBe(page.viewportSize()!.height - 16)
  if (info.project.use.isMobile) expect(line!.width).toBeLessThanOrEqual(780)
  else {
    expect(line!.width).toBeGreaterThan(780)
    expect(line!.width).toBeLessThanOrEqual(1080)
  }
  expect(await page.locator('main').evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
  if (info.project.use.isMobile) {
    const actions = rows.nth(2).locator('.message-actions')
    await expect(actions).toHaveCSS('opacity', '0')
    await assistant.tap()
    await expect(actions).toHaveCSS('opacity', '1')
    await rows.nth(4).locator('time').tap()
    await expect(actions).toHaveCSS('opacity', '0')
  } else {
    const actions = rows.nth(2).locator('.message-actions')
    await expect(actions).toHaveCSS('opacity', '0')
    await assistant.hover()
    await expect(actions).toHaveCSS('opacity', '1')
    // User message action bar overhanging next receipt row must not be blocked by receipt container
    const firstUser = rows.nth(0)
    const firstUserBubble = firstUser.locator('.thread-bubble')
    const firstUserQuote = firstUser.getByRole('button', { name: '引用', exact: true })
    await firstUserBubble.focus()
    const firstUserQuoteBox = (await firstUserQuote.boundingBox())!
    const receiptRowBox = (await rows.nth(1).locator('article[data-kind="receipt"]').boundingBox())!
    expect(firstUserQuoteBox.y + firstUserQuoteBox.height).toBeGreaterThan(receiptRowBox.y)
    // Hover empty space inside receipt row right beside the action bar — must NOT steal z-index/pointer events
    await page.mouse.move(firstUserQuoteBox.x - 16, receiptRowBox.y + receiptRowBox.height / 2)
    await firstUserQuote.click({ timeout: 2_000 })
    await expect(page.getByLabel('待发送引用')).toContainText('周末想带相机出门走走')
    await page.getByRole('button', { name: '取消引用' }).click()
    // Hover user bubble -> click action bar directly without receipt row intercepting
    await firstUserBubble.hover()
    await firstUserQuote.click({ timeout: 2_000 })
    await expect(page.getByLabel('待发送引用')).toContainText('周末想带相机出门走走')
    await page.getByRole('button', { name: '取消引用' }).click()
    await assistant.hover()
    await expect(actions).toHaveCSS('opacity', '1')
    const bubbleBox = await assistant.boundingBox()
    const actionsBox = await actions.boundingBox()
    expect(actionsBox!.y).toBeGreaterThanOrEqual(bubbleBox!.y + bubbleBox!.height)
    expect(actionsBox!.x).toBeCloseTo(bubbleBox!.x, 0)
    await assistant.click()
    await rows.nth(4).locator('time').hover()
    await expect(actions).toHaveCSS('opacity', '1')
    await rows.nth(4).locator('time').click()
    await expect(actions).toHaveCSS('opacity', '0')
    await assistant.click({ button: 'right' })
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    await menu.getByRole('menuitem', { name: '引用', exact: true }).click()
    await expect(menu).toHaveCount(0)
    await expect(page.getByLabel('待发送引用')).toContainText('可以从河边开始')
    await page.getByRole('button', { name: '取消引用' }).click()
    // Ensure a hovered/focused message scrolled behind the header never covers the Hachimi settings pill
    await page.locator('.dot-scroll').evaluate((el) => { el.scrollTop = 48 })
    await assistant.hover()
    await assistant.focus()
    const identity = page.locator('.header-identity')
    const identityBox = await identity.boundingBox()
    const hitIdentity = await page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y)
      return Boolean(hit?.closest('.header-identity'))
    }, { x: identityBox!.x + identityBox!.width / 2, y: identityBox!.y + identityBox!.height / 2 })
    expect(hitIdentity).toBe(true)
  }
  await page.screenshot({ path: info.outputPath('chat-light.png') })
  await navigate(page, '通用')
  const dialog = page.getByRole('dialog', { name: '通用' })
  await expectPairingOnly(dialog)
  await expect(dialog.getByRole('navigation').getByRole('button')).toHaveText(['通用', '账号', '自动化', '应用', '保险库', '记忆', '关于'])
  await expect(dialog.getByRole('button', { name: '取消配对' })).toBeVisible()
  await page.screenshot({ path: info.outputPath('management-light.png'), animations: 'disabled' })
  await dialog.getByRole('combobox', { name: '主题' }).selectOption('dark')
  await expect(dialog).toHaveCSS('background-color', 'rgb(27, 27, 30)')
  await page.screenshot({ path: info.outputPath('management-dark.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: /^Hachimi，设置与管理/ })).toBeFocused()
  await page.evaluate(() => {
    speechSynthesis.speak = (utterance) => {
      document.addEventListener('finish-test-speech', () => utterance.dispatchEvent(new Event('end')), { once: true })
    }
  })
  const reply = rows.nth(2)
  const play = reply.getByRole('button', { name: '朗读', exact: true })
  const stop = reply.getByRole('button', { name: '停止朗读', exact: true })
  await assistant.focus()
  await play.click()
  await expect(stop).toBeVisible()
  await stop.click()
  await expect(play).toBeVisible()
  await play.click()
  await page.evaluate(() => document.dispatchEvent(new Event('finish-test-speech')))
  await expect(play).toBeVisible()
})

test('助手提示卡片按 GitHub Alert 渲染，引用预览自动剥离 Markdown 标记', async ({ page, gateway }) => {
  await page.route('**/api/primary/bootstrap?*', async (route) => {
    const response = await route.fetch()
    const state = primaryBootstrapSchema.parse(await response.json())
    const now = Date.now() - 60_000
    const tailMessages = [{
      id: 'alert-msg-1', localId: null, sessionId: state.session.id, turnId: null, seq: 1,
      role: 'assistant' as const, attachments: [], createdAtMs: now,
      text: '> [!TIP]\n> **安全与隐私合规**：先在测试环境确认权限边界。',
    }]
    await route.fulfill({ response, json: { ...state, tailMessages, oldestLoadedSeq: 1, syncedSeq: 1 } })
  })
  await openDot(page, gateway)
  const tip = page.locator('.markdown-alert[data-alert="tip"]')
  await expect(tip).toBeVisible()
  await expect(tip.locator('.markdown-alert-title')).toHaveText('提示')
  await expect(tip.locator('.markdown-alert-body')).toHaveText('安全与隐私合规：先在测试环境确认权限边界。')
  const bubble = page.getByRole('list', { name: '消息' }).locator('.thread-bubble').first()
  await bubble.focus()
  await page.getByRole('button', { name: '引用', exact: true }).click()
  await expect(page.getByLabel('待发送引用')).toContainText('安全与隐私合规：先在测试环境确认权限边界。')
  await expect(page.getByLabel('待发送引用')).not.toContainText('**')
  await expect(page.getByLabel('待发送引用')).not.toContainText('[!TIP]')
})

test.describe('移动端长文本气泡宽度', () => {
  test.skip(({ isMobile }) => !isMobile, 'Mobile 390×844 layout')

  test('移动端长文本与表格消息气泡不被隐藏操作按钮挤压成半屏', async ({ page, gateway }) => {
    await page.route('**/api/primary/bootstrap?*', async (route) => {
    const response = await route.fetch()
    const state = primaryBootstrapSchema.parse(await response.json())
    const now = Date.now() - 60_000
    const tailMessages = [
      {
        id: 'mobile-long-1', localId: null, sessionId: state.session.id, turnId: null, seq: 1,
        role: 'assistant' as const, attachments: [], createdAtMs: now,
        text: '这是一段用于验证移动端气泡宽度的长文本回复，确保右侧隐藏的操作按钮不会把正文气泡挤成只有半屏宽度的窄条。',
      },
      {
        id: 'mobile-table-2', localId: null, sessionId: state.session.id, turnId: null, seq: 2,
        role: 'assistant' as const, attachments: [], createdAtMs: now + 1000,
        text: '| 项目 | 说明 | 负责人 | 状态 |\n| --- | --- | --- | --- |\n| 气泡布局 | 移动端列宽展开并保持表格横向可滚动 | 前端 | 已完成 |',
      },
    ]
    await route.fulfill({ response, json: { ...state, tailMessages, oldestLoadedSeq: 1, syncedSeq: 2 } })
  })
  await openDot(page, gateway)
  const columnWidth = await page.locator('.dot-column.thread-column').evaluate((element) => element.getBoundingClientRect().width)
  const bubbles = page.getByRole('list', { name: '消息' }).locator('article[data-variant="assistant"] .thread-bubble')
  await expect(bubbles).toHaveCount(2)
  for (const index of [0, 1]) {
    const box = await bubbles.nth(index).boundingBox()
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(columnWidth * 0.72)
  }
    expect(await page.locator('main').evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0)
  })
})

test.describe('桌面端宽屏容器查询布局', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop wide layout & header spacing')

  test('桌面端容器查询扩展宽屏列宽并保持顶栏呼吸间距与子会话对齐', async ({ page, gateway }) => {
    await page.route('**/api/primary/bootstrap?*', async (route) => {
    const response = await route.fetch()
    const state = primaryBootstrapSchema.parse(await response.json())
    const tailMessages = [{
      id: 'wide-msg-1', localId: null, sessionId: state.session.id, turnId: null, seq: 1,
      role: 'assistant' as const, attachments: [], createdAtMs: Date.now() - 60_000,
      text: '这是一段足够长的消息文本，用来验证在宽屏桌面端容器宽度超过九百像素时，气泡最大宽度可以从原来的五百四十像素优雅扩展到七百四十像素。'
        + '同时当窗口变窄或打开分栏子会话导致容器宽度小于九百像素时，气泡与消息列会自动收窄回紧凑阅读比例。',
    }]
    await route.fulfill({ response, json: { ...state, tailMessages, oldestLoadedSeq: 1, syncedSeq: 1 } })
  })
  await openDot(page, gateway)

  const stage = page.locator('.conversation-stage')
  const header = page.locator('.dot-header')
  expect(await stage.evaluate((el) => getComputedStyle(el).getPropertyValue('--chat-header-height').trim())).toBe('72px')
  await expect(header).toHaveCSS('height', '72px')
  await expect(header).toHaveCSS('padding-top', '10px')

  const wideColumn = await page.locator('.dot-column.thread-column').boundingBox()
  const wideBubble = await page.locator('.thread-bubble').first().boundingBox()
  expect(wideColumn!.width).toBe(1080)
  expect(wideBubble!.width).toBeGreaterThan(540)
  expect(wideBubble!.width).toBeLessThanOrEqual(740)

  await page.setViewportSize({ width: 860, height: 800 })
  const narrowColumn = await page.locator('.dot-column.thread-column').boundingBox()
  const narrowBubble = await page.locator('.thread-bubble').first().boundingBox()
  expect(narrowColumn!.width).toBeLessThanOrEqual(780)
  expect(narrowBubble!.width).toBeLessThanOrEqual(540)

  await page.setViewportSize({ width: 1280, height: 800 })
  const created = await gateway.request('task-threads', {
    method: 'POST', body: { localId: 'align-thread', text: '对齐检查', title: '分栏对齐' },
  })
  expect(created.status).toBe(200)
  await page.getByRole('button', { name: /^后台进行中|^任务与子会话/u }).first().click()
  const drawer = page.getByRole('dialog', { name: '任务与子会话' })
  await drawer.getByRole('button', { name: /分栏对齐/u }).first().click()
  const taskHeader = page.locator('.task-pane-header')
  await expect(taskHeader).toHaveCSS('height', '72px')
  await expect(taskHeader).toHaveCSS('padding-top', '10px')
    const splitColumn = await page.locator('.primary-conversation .dot-column.thread-column').boundingBox()
    expect(splitColumn!.width).toBeLessThanOrEqual(780)
  })

  test('单字用户气泡斜向移动至最左侧引用按钮不丢悬停，且不触发下一条收据行拦截', async ({ page, gateway }) => {
    await page.route('**/api/primary/bootstrap?*', async (route) => {
      const response = await route.fetch()
      const state = primaryBootstrapSchema.parse(await response.json())
      const now = Date.now() - 60_000
      const tailMessages = [
        { id: 'short-user-1', localId: null, sessionId: state.session.id, turnId: null, seq: 1, role: 'user' as const, attachments: [], createdAtMs: now, text: '好' },
        { id: 'short-receipt-2', localId: null, sessionId: state.session.id, turnId: null, seq: 2, role: 'assistant' as const, kind: 'receipt' as const, attachments: [], createdAtMs: now + 500, text: '好的，我来处理一下。' },
      ]
      await route.fulfill({ response, json: { ...state, tailMessages, oldestLoadedSeq: 1, syncedSeq: 2 } })
    })
    await openDot(page, gateway)
    const rows = page.getByRole('list', { name: '消息' }).locator(':scope > li')
    const shortUser = rows.nth(0)
    const bubble = shortUser.locator('.thread-bubble')
    const actions = shortUser.locator('.message-actions')
    const quote = shortUser.getByRole('button', { name: '引用', exact: true })

    const bubbleBox = (await bubble.boundingBox())!
    const quoteBox = (await quote.boundingBox())!
    // Toolbar is wider than the 1-char bubble: leftmost button sits strictly to the left of bubble's left edge
    expect(quoteBox.x).toBeLessThan(bubbleBox.x)

    // Move mouse to bubble center WITHOUT focusing, then glide diagonally in 20 steps to leftmost Quote button
    await page.mouse.move(bubbleBox.x + bubbleBox.width / 2, bubbleBox.y + bubbleBox.height / 2)
    await expect(actions).toHaveCSS('opacity', '1')
    await page.mouse.move(quoteBox.x + quoteBox.width / 2, quoteBox.y + quoteBox.height / 2, { steps: 20 })
    await expect(actions).toHaveCSS('opacity', '1')
    await expect(actions).toHaveCSS('pointer-events', 'auto')
    await page.mouse.click(quoteBox.x + quoteBox.width / 2, quoteBox.y + quoteBox.height / 2)
    await expect(page.getByLabel('待发送引用')).toHaveText('好')
  })
})

test('单字用户气泡与助手气泡复制提示锚定在操作栏内侧，不遮挡气泡且不越界', async ({ page, gateway }, info) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => undefined },
    })
  })
  await page.route('**/api/primary/bootstrap?*', async (route) => {
    const response = await route.fetch()
    const state = primaryBootstrapSchema.parse(await response.json())
    const now = Date.now() - 60_000
    const tailMessages = [
      { id: 'copy-short-user', localId: null, sessionId: state.session.id, turnId: null, seq: 1, role: 'user' as const, attachments: [], createdAtMs: now, text: '/' },
      { id: 'copy-assistant', localId: null, sessionId: state.session.id, turnId: null, seq: 2, role: 'assistant' as const, attachments: [], createdAtMs: now + 500, text: '你好！请问有什么我可以帮你的？' },
    ]
    await route.fulfill({ response, json: { ...state, tailMessages, oldestLoadedSeq: 1, syncedSeq: 2 } })
  })
  await openDot(page, gateway)
  const rows = page.getByRole('list', { name: '消息' }).locator(':scope > li')
  const viewport = page.viewportSize()!

  // 1-char user bubble
  const userRow = rows.nth(0)
  const userBubble = userRow.locator('.thread-bubble')
  const userActions = userRow.locator('.message-actions')
  const userStatus = userRow.locator('.message-action-status')
  if (info.project.use.isMobile) await userBubble.tap()
  else await userBubble.hover()
  await expect(userActions).toHaveCSS('opacity', '1')
  await userRow.getByRole('button', { name: '复制', exact: true }).click()
  await expect(userStatus).toHaveText('已复制')
  const userBubbleBox = (await userBubble.boundingBox())!
  const userActionsBox = (await userActions.boundingBox())!
  const userStatusBox = (await userStatus.boundingBox())!
  expect(userStatusBox.y).toBeGreaterThanOrEqual(userBubbleBox.y + userBubbleBox.height)
  expect(userStatusBox.x + userStatusBox.width).toBeLessThanOrEqual(userActionsBox.x)
  expect(userStatusBox.x).toBeGreaterThanOrEqual(0)

  // Assistant bubble
  const assistantRow = rows.nth(1)
  const assistantBubble = assistantRow.locator('.thread-bubble')
  const assistantActions = assistantRow.locator('.message-actions')
  const assistantStatus = assistantRow.locator('.message-action-status')
  if (info.project.use.isMobile) await assistantBubble.tap()
  else await assistantBubble.hover()
  await expect(assistantActions).toHaveCSS('opacity', '1')
  await assistantRow.getByRole('button', { name: '复制', exact: true }).click()
  await expect(assistantStatus).toHaveText('已复制')
  const assistantBubbleBox = (await assistantBubble.boundingBox())!
  const assistantActionsBox = (await assistantActions.boundingBox())!
  const assistantStatusBox = (await assistantStatus.boundingBox())!
  expect(assistantStatusBox.y).toBeGreaterThanOrEqual(assistantBubbleBox.y + assistantBubbleBox.height)
  expect(assistantStatusBox.x).toBeGreaterThanOrEqual(assistantActionsBox.x + assistantActionsBox.width)
  expect(assistantStatusBox.x + assistantStatusBox.width).toBeLessThanOrEqual(viewport.width)
})

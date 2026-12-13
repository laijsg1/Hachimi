import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { ambientResponseSchema, taskThreadBootstrapSchema, taskThreadPrimaryBootstrapSchema, taskThreadSchema } from '@hachimi/protocol'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.use({ desktopEnabled: true, vaultEnabled: true })

test('BUG-36 & BUG-33: 深色模式设置控件可读性与 390px 英文导航顺滑滚动', async ({ page, gateway }, info) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.route('**/api/ambient?*', async (route) => {
    await route.fulfill({
      json: ambientResponseSchema.parse({
        activeHours: '08:00-22:00',
        grants: [{
          id: 'grant-1',
          connectorKind: 'composio',
          accountId: 'acct-1',
          label: 'Gmail 收件箱',
          grantedReadTools: ['gmail_list'],
          scopeHint: '只读最近邮件',
          grantGeneration: 1,
          intervalMs: 900_000,
          enabled: true,
          lastSyncAtMs: null,
          lastStatus: 'ready',
          canRestrict: false,
        }],
        watches: [],
      }),
    })
  })
  await openDot(page, gateway)
  await navigate(page, '通用')
  const dialog = page.getByRole('dialog')

  // 1. Disabled buttons in dark mode have high contrast (opacity: 1, contrast >= 4.5)
  const saveBtn = dialog.locator('.drawer-content button:disabled').first()
  await expect(saveBtn).toBeVisible()
  const btnMetrics = await saveBtn.evaluate((btn) => {
    const cs = getComputedStyle(btn)
    const parseRgb = (str: string) => {
      const m = str.match(/\d+/gu)?.map(Number) ?? [0, 0, 0]
      return m.slice(0, 3).map((c) => {
        const v = c / 255
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      })
    }
    const lum = (rgb: number[]) => rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722
    const fg = lum(parseRgb(cs.color))
    const bg = lum(parseRgb(cs.backgroundColor))
    return {
      opacity: cs.opacity,
      ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
    }
  })
  expect(btnMetrics.opacity).toBe('1')
  expect(btnMetrics.ratio).toBeGreaterThanOrEqual(4.5)

  // 2. Dark mode selects & options in General and Vault
  const selectStyles = await dialog.locator('.drawer-content select').evaluateAll((els) =>
    els.map((sel) => {
      const cs = getComputedStyle(sel)
      const opt = sel.querySelector('option')
      const ocs = opt ? getComputedStyle(opt) : null
      return {
        colorScheme: cs.colorScheme,
        bg: cs.backgroundColor,
        color: cs.color,
        optionBg: ocs?.backgroundColor,
        optionColor: ocs?.color,
      }
    }),
  )
  for (const s of selectStyles) {
    expect(s.colorScheme).toBe('dark')
    expect(s.bg).not.toBe('rgba(0, 0, 0, 0)')
    expect(s.optionBg).not.toBe('rgba(0, 0, 0, 0)')
  }

  // 3. Vault select.dot-field has dark background & dark options
  await dialog.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '保险库' }).click()
  await dialog.getByRole('button', { name: 'API 凭据与操作模板' }).click()
  const api = dialog.getByRole('region', { name: 'API 凭据', exact: true })
  await api.getByLabel('凭据标签').fill('Dark Select API')
  await api.getByLabel('API 密钥', { exact: true }).fill('sk-dark-1234')
  await api.getByRole('button', { name: '保存 API 凭据' }).click()
  await expect(api.getByRole('region', { name: 'Dark Select API' })).toBeVisible()
  const vaultSelectStyles = await dialog.locator('.drawer-content select.dot-field').evaluateAll((els) =>
    els.map((sel) => {
      const cs = getComputedStyle(sel)
      const opt = sel.querySelector('option')
      const ocs = opt ? getComputedStyle(opt) : null
      return {
        colorScheme: cs.colorScheme,
        bg: cs.backgroundColor,
        color: cs.color,
        optionBg: ocs?.backgroundColor,
        optionColor: ocs?.color,
      }
    }),
  )
  expect(vaultSelectStyles.length).toBeGreaterThan(0)
  for (const s of vaultSelectStyles) {
    expect(s.colorScheme).toBe('dark')
    expect(s.bg).toBe('rgb(27, 27, 30)')
    expect(s.optionBg).toBe('rgb(27, 27, 30)')
  }

  // 3b. Apps inline ambient card border uses --border (not Tailwind v4 default currentColor white) in dark mode
  await dialog.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '应用' }).click()
  const grantCard = dialog.getByRole('region', { name: 'Gmail 收件箱', exact: true })
  await expect(grantCard).toBeVisible()
  await grantCard.getByRole('button', { name: /Gmail 收件箱/u }).click()
  const awareness = grantCard.getByRole('group', { name: '数据源感知' })
  await expect(awareness).toBeVisible()
  const grantBorderColor = await awareness.evaluate((el) => getComputedStyle(el).borderTopColor)
  expect(grantBorderColor).not.toBe('rgb(244, 244, 245)')
  expect(grantBorderColor).toBe('rgba(255, 255, 255, 0.08)')

  // 4. Mobile 390px English settings nav scrolls smoothly without clipping or horizontal page overflow
  if (info.project.use.isMobile) {
    await dialog.getByRole('navigation', { name: '管理分类' }).getByRole('button', { name: '通用' }).click()
    await dialog.getByRole('combobox', { name: '语言' }).selectOption('en')
    const nav = dialog.getByRole('navigation', { name: 'Settings categories' })
    await expect(nav).toHaveAttribute('data-overflow-right', '')
    const aboutBtn = nav.getByRole('button', { name: 'About', exact: true })
    await aboutBtn.click()
    await expect(aboutBtn).toHaveAttribute('aria-current', 'page')
    await expect.poll(async () => {
      const box = await aboutBtn.boundingBox()
      return box ? box.x + box.width : 999
    }).toBeLessThanOrEqual(390)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

    const generalBtn = nav.getByRole('button', { name: 'General', exact: true })
    await generalBtn.focus()
    await page.keyboard.press('Enter')
    await expect(generalBtn).toHaveAttribute('aria-current', 'page')
    await expect.poll(async () => (await generalBtn.boundingBox())?.x ?? -1).toBeGreaterThanOrEqual(0)
    await dialog.getByRole('combobox', { name: 'Language' }).selectOption('zh-CN')
  }
})

test('BUG-25, BUG-07, BUG-38, BUG-39, BUG-32, BUG-16: 报告下载、宽表/长代码横滑、无遮挡滚底、流内操作条与复制反馈', async ({ page, gateway }, info) => {
  const mobile = Boolean(info.project.use.isMobile)
  const expectedBytes = Buffer.from('# 报告正文\n\n- 核对完成\n')
  const attId = '11111111-1111-4111-8111-111111111111'

  const created = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: 'markdown-thread', text: '生成宽表与报告', title: '排版与链接验证' },
  })
  const thread = taskThreadSchema.parse((await created.json()).taskThread)

  await page.route(`**/api/attachments/${attId}`, async (route) => {
    const auth = route.request().headers().authorization
    if (!auth?.startsWith('Bearer ')) {
      await route.fulfill({ status: 401 })
      return
    }
    await route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="summary.md"',
      },
      body: expectedBytes,
    })
  })

  const wideTable10 = [
    '| C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 | C9 | C10 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...Array.from({ length: 5 }, (_, r) =>
      `| R${r + 1}-项目名称 | R${r + 1}-模块 | R${r + 1}-状态 | R${r + 1}-负责人 | R${r + 1}-说明列内容 | R${r + 1}-指标A | R${r + 1}-指标B | R${r + 1}-备注 | R${r + 1}-日期 | R${r + 1}-末列值 |`,
    ),
  ].join('\n')

  const shortTable2 = '| 项目 | 状态 |\n| --- | --- |\n| 门禁 | 通过 |'
  const longCode = '```ts\nconst longIdentifier = "' + 'ABCDEFGHIJ0123456789_'.repeat(6) + 'END_MARKER";\n```'

  const msgId = '33333333-3333-4333-8333-333333333333'
  const userReplyId = '44444444-4444-4444-8444-444444444444'
  const steps = [{
    seq: 1,
    text: '步骤中的链接：[步骤报告](reports/scope-1/summary.md) 与 [本地文件](file:///tmp/reports/summary.md) 与 [缺失](file:///tmp/reports/missing.md)',
  }]

  await page.route(`**/api/task-threads/${thread.sessionId}/bootstrap*`, async (route) => {
    const res = await route.fetch()
    const base = taskThreadBootstrapSchema.parse(await res.json())
    const seqBase = Math.max(base.syncedSeq, 1)
    const now = Date.now()
    const payload = taskThreadBootstrapSchema.parse({
      ...base,
      tailMessages: [
        {
          id: msgId,
          localId: null,
          sessionId: thread.sessionId,
          turnId: null,
          seq: seqBase + 1,
          role: 'assistant',
          kind: 'worker_result',
          text: [
            '正文链接：[作用域报告](reports/scope-1/summary.md) · [沙箱报告](sandbox:/workspace/reports/summary.md) · [危险](javascript:alert(1))',
            '',
            wideTable10,
            '',
            shortTable2,
            '',
            longCode,
          ].join('\n'),
          steps,
          attachments: [{ id: attId, name: 'summary.md', mediaType: 'text/markdown', url: `/api/attachments/${attId}` }],
          createdAtMs: now - 5000,
        },
        {
          id: userReplyId,
          localId: null,
          sessionId: thread.sessionId,
          turnId: null,
          seq: seqBase + 2,
          role: 'user',
          text: '请继续核对第 10 列',
          replyTo: { id: msgId, role: 'assistant', turnId: null, previewText: '正文链接：作用域报告' },
          attachments: [],
          createdAtMs: now - 1000,
        },
      ],
      oldestLoadedSeq: seqBase + 1,
      syncedSeq: seqBase + 2,
    })
    await route.fulfill({ response: res, json: payload })
  })

  await openDot(page, gateway)
  await page.getByRole('button', { name: '打开子会话 ' + thread.title }).click()

  const pane = page.getByRole('region', { name: '子会话', exact: true })
  await expect(pane).toBeVisible()
  await expect(pane.locator('.dot-markdown-table-wrap').first()).toBeVisible()

  // BUG-25: Zero empty href="", step & main report links trigger authenticated downloads
  expect(await pane.locator('a[href=""]').count()).toBe(0)
  expect(await pane.locator('a[href^="javascript:"]').count()).toBe(0)

  const pageUrlBefore = page.url()
  for (const label of ['步骤报告', '本地文件', '作用域报告', '沙箱报告']) {
    const dlPromise = page.waitForEvent('download')
    await pane.getByRole('button', { name: label, exact: true }).click()
    const dl = await dlPromise
    expect(dl.suggestedFilename()).toBe('summary.md')
    expect(await readFile(await dl.path())).toEqual(expectedBytes)
    expect(page.url()).toBe(pageUrlBefore)
  }

  // BUG-07 & BUG-38: 10-col table stays un-squashed, scrolls horizontally to C10, 2-col table doesn't overflow, long <pre> scrolls to END_MARKER
  const tables = pane.locator('.dot-markdown-table-wrap')
  await expect(tables).toHaveCount(2)
  const tableBox10 = await tables.nth(0).boundingBox()
  expect(tableBox10!.height).toBeLessThan(600)
  expect(await tables.nth(0).evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  expect(await tables.nth(1).evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

  await tables.nth(0).evaluate((el) => { el.scrollLeft = el.scrollWidth })
  await expect(tables.nth(0).getByText('R5-末列值')).toBeVisible()

  const pre = pane.locator('pre').first()
  expect(await pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await pre.evaluate((el) => { el.scrollLeft = el.scrollWidth })
  await expect(pre).toContainText('END_MARKER')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  // BUG-39: scroll up into table middle; scroll-bottom dock does not cover table cells & can be clicked
  const scroller = pane.locator('.dot-scroll')
  await scroller.evaluate((el) => { el.scrollTop = 40 })
  const scrollBottom = pane.getByRole('button', { name: '滚动到底部' })
  await expect(scrollBottom).toBeVisible()
  const [scrollerBox, scrollBottomBox] = await Promise.all([scroller.boundingBox(), scrollBottom.boundingBox()])
  if (mobile) {
    expect(scrollBottomBox!.y).toBeGreaterThanOrEqual(scrollerBox!.y + scrollerBox!.height - 1)
  } else {
    expect(
      scrollBottomBox!.y >= scrollerBox!.y + scrollerBox!.height - 1
      || scrollBottomBox!.x >= scrollerBox!.x + scrollerBox!.width - 60,
    ).toBe(true)
  }

  // BUG-16 & BUG-32: Copy feedback + mobile in-flow actions do not overlap next message's quote pill
  const assistantMsg = pane.locator('article[data-variant="assistant"]:not([data-step])').first()
  const assistantBubble = assistantMsg.locator('.thread-bubble')
  await assistantBubble.click({ position: { x: 12, y: 12 } })
  const actions = assistantMsg.locator('.message-actions')
  await expect(actions).toHaveCSS('opacity', '1')

  if (mobile) {
    const nextQuote = pane.locator('[data-message-id="' + userReplyId + '"] .thread-quote')
    const [actionsBox, quoteBox] = await Promise.all([actions.boundingBox(), nextQuote.boundingBox()])
    expect(actionsBox!.y + actionsBox!.height).toBeLessThanOrEqual(quoteBox!.y + 1)
    await nextQuote.click()
  }

  await assistantBubble.click({ position: { x: 12, y: 12 } })
  const copyBtn = assistantMsg.getByRole('button', { name: '复制', exact: true })
  await copyBtn.click()
  await expect(assistantMsg).toHaveAttribute('data-copy-status', 'copied')
  await expect(assistantMsg.getByRole('button', { name: '已复制', exact: true })).toHaveAttribute('data-copied', 'true')
  await expect(assistantMsg.locator('.message-action-status')).toHaveText('已复制')
})

test('BUG-06, BUG-09a, BUG-22, BUG-24, BUG-08, BUG-30: 顶栏/子会话/右键/草稿回归', async ({ page, gateway }, info) => {
  const mobile = Boolean(info.project.use.isMobile)
  const abortedUrls: string[] = []
  page.on('requestfailed', (req) => {
    if (new URL(req.url()).pathname === '/api/primary/tasks' && req.failure()?.errorText === 'net::ERR_ABORTED') {
      abortedUrls.push(req.url())
    }
  })

  // Create two same-named threads with distinct models (BUG-22)
  const t1Res = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: 'dup-1', text: '同名核对任务一', title: '同名核对' },
  })
  const t1Created = await t1Res.json()
  const t1 = taskThreadSchema.parse(t1Created.taskThread)
  const t1TurnId = (t1Created.turn?.id as string | undefined) ?? '77777777-7777-4777-8777-777777777777'

  const t2Res = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: 'dup-2', text: '同名核对任务二', title: '同名核对' },
  })
  const t2 = taskThreadSchema.parse((await t2Res.json()).taskThread)
  await gateway.request('v2/capabilities?waitForModels=1')
  await expect.poll(async () => {
    const res = await gateway.request(`task-threads/${t2.sessionId}/config`, {
      method: 'PATCH',
      body: { routingMode: 'pinned', model: 'gemini-4-neon' },
    })
    return res.status
  }, { timeout: 15_000 }).toBe(200)

  // Seed long multi-paragraph message, persisted steps, and /compact command in t1 via bootstrap route
  const longParagraphs = Array.from({ length: 18 }, (_, i) =>
    `第 ${i + 1} 段长回复正文：用于在子会话超长多段消息中部测试右键上下文菜单是否稳定弹出而不被截断或误关闭。`,
  ).join('\n\n')
  const longMsgId = '55555555-5555-4555-8555-555555555555'
  const compactMsgId = '66666666-6666-4666-8666-666666666666'

  await page.route(`**/api/task-threads/${t1.sessionId}/bootstrap*`, async (route) => {
    const res = await route.fetch()
    const base = taskThreadBootstrapSchema.parse(await res.json())
    const seqBase = Math.max(base.syncedSeq, 1)
    const now = Date.now()
    const payload = taskThreadBootstrapSchema.parse({
      ...base,
      tailMessages: [
        {
          id: longMsgId,
          localId: null,
          sessionId: t1.sessionId,
          turnId: null,
          seq: seqBase + 1,
          role: 'assistant',
          kind: 'worker_result',
          text: longParagraphs,
          steps: [{ seq: 1, text: '已落库执行步骤：核对 Gmail 摘要。' }],
          attachments: [],
          createdAtMs: now - 4000,
        },
        {
          id: compactMsgId,
          localId: 'compact-cmd-1',
          sessionId: t1.sessionId,
          turnId: t1TurnId,
          seq: seqBase + 2,
          role: 'system',
          text: '/compact 保留核心结论',
          attachments: [],
          createdAtMs: now - 2000,
        },
      ],
      oldestLoadedSeq: seqBase + 1,
      syncedSeq: seqBase + 2,
    })
    await route.fulfill({ response: res, json: payload })
  })

  await openDot(page, gateway)

  // BUG-06: Desktop keeps both ActiveTasks badge and .header-threads button visible simultaneously
  if (!mobile) {
    await expect(page.locator('.header-threads')).toBeVisible()
    await page.setViewportSize({ width: 960, height: 800 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.setViewportSize({ width: 1280, height: 800 })

    // BUG-22: Drawer lists both same-named threads with model/meta info and aria-labelledby preserves exact title match
    await page.locator('.header-threads').click()
    const drawer = page.getByRole('dialog', { name: '任务与子会话' })
    const dupButtons = drawer.getByRole('button', { name: '同名核对', exact: true })
    await expect(dupButtons).toHaveCount(2)
    await expect(drawer.getByText(/gemini-4-neon/)).toBeVisible()
    await drawer.getByRole('button', { name: '关闭', exact: true }).click()
  }

  // Open t1 and test BUG-24 (long body + step right-click), BUG-08 (/compact), and BUG-30 (draft persistence)
  await page.getByRole('button', { name: '打开子会话 同名核对' }).first().click()
  const pane = page.getByRole('region', { name: '子会话', exact: true })
  await expect(pane).toBeVisible()

  if (mobile) {
    await pane.locator('.task-title-capsule').click()
    const sheet = page.getByRole('dialog', { name: '切换对话' })
    await expect(sheet.getByRole('button', { name: '同名核对', exact: true })).toHaveCount(2)
    await expect(sheet.getByText(/gemini-4-neon/)).toBeVisible()
    await page.keyboard.press('Escape')
  }

  // BUG-08: /compact renders with data-variant="user" data-command="compact"
  const compactBubble = pane.locator('article[data-command="compact"]')
  await expect(compactBubble).toHaveAttribute('data-variant', 'user')

  // BUG-24: Right-click persisted step and middle of long multi-paragraph body (even with stale selection elsewhere)
  if (!mobile) {
    await page.evaluate(() => {
      const sel = window.getSelection()
      const header = document.querySelector('.dot-header')
      if (sel && header?.firstChild) {
        const range = document.createRange()
        range.selectNodeContents(header)
        sel.removeAllRanges()
        sel.addRange(range)
      }
    })
    const stepBubble = pane.locator('.task-step-item .thread-bubble').first()
    await stepBubble.click({ button: 'right' })
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: '复制本步' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)

    const longBubble = pane.locator('article[data-variant="assistant"]:not([data-step]) .thread-bubble').first()
    await longBubble.scrollIntoViewIfNeeded()
    await longBubble.click({ button: 'right' })
    await expect(page.getByRole('menu')).toBeVisible()
    await page.keyboard.press('Escape')
  }

  // BUG-30: Unsent subsession draft survives page.reload()
  const threadInput = pane.getByRole('textbox', { name: '任务', exact: true })
  await threadInput.fill('刷新后仍保留的子会话草稿')
  await page.reload()
  await waitForConnected(page)
  await page.getByRole('button', { name: '打开子会话 同名核对' }).first().click()
  await expect(pane.getByRole('textbox', { name: '任务', exact: true })).toHaveValue('刷新后仍保留的子会话草稿')

  // Double-click toolbar pill does not select toolbar text (BUG-39)
  const modelPill = pane.getByRole('button', { name: '模型', exact: true })
  if (await modelPill.isVisible()) {
    await modelPill.dblclick()
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')
  }

  // BUG-09a: Zero net::ERR_ABORTED on /api/primary/tasks
  expect(abortedUrls).toEqual([])
})

test.describe('BUG-18, BUG-19, BUG-20, BUG-23: 待确认顶栏橙标、过时进度文案屏蔽与多行待启动摘要', () => {
  test.use({ scenario: 'browser-timeline', workerSlots: 2 })

  test('顶栏待确认高亮、awaiting 屏蔽过时进度文案、pending_start 多行摘要与主会话单气泡流式输出', async ({ page, gateway }, info) => {
    const mobile = Boolean(info.project.use.isMobile)
    const awaitingId = '77777777-7777-4777-8777-777777777771'
    const pendingId = '88888888-8888-4888-8888-888888888882'
    const now = Date.now()
    const multilinePreview = '第一行目标\n第二行约束\n第三行步骤\n第四行验收\n第五行说明'

    await page.route('**/api/primary/bootstrap?*', async (route) => {
      const response = await route.fetch()
      const state = taskThreadPrimaryBootstrapSchema.parse(await response.json())
      const awaitingThread = {
        sessionId: awaitingId,
        anchorMessageId: '77777777-7777-4777-8777-777777777779',
        title: '高风险审批子任务',
        cwd: '/repo/demo',
        branchLabel: 'main',
        status: 'awaiting_permission' as const,
        statusLabel: '正在执行终端命令检查状态。',
        launchState: 'started' as const,
        config: { routingMode: 'auto' as const, model: null, thoughtLevel: null },
        latestPreview: '需要确认后继续',
        lastActiveAtMs: now - 1000,
        createdAtMs: now - 2000,
        updatedAtMs: now - 1000,
        version: 1,
      }
      const pendingThread = {
        sessionId: pendingId,
        anchorMessageId: '88888888-8888-4888-8888-888888888889',
        title: '多行待启动任务',
        cwd: '/repo/demo',
        branchLabel: 'main',
        status: 'pending_start' as const,
        statusLabel: null,
        launchState: 'pending' as const,
        config: { routingMode: 'auto' as const, model: null, thoughtLevel: null },
        latestPreview: multilinePreview,
        lastActiveAtMs: now,
        createdAtMs: now - 1000,
        updatedAtMs: now,
        version: 1,
      }
      const toAnchor = (thread: typeof awaitingThread | typeof pendingThread, seq: number) => {
        const { anchorMessageId, createdAtMs: _c, updatedAtMs: _u, ...meta } = thread
        return {
          id: anchorMessageId,
          localId: null,
          sessionId: state.session.id,
          turnId: null,
          seq,
          role: 'system' as const,
          kind: 'task_thread_anchor' as const,
          text: '',
          attachments: [],
          createdAtMs: now,
          taskThread: meta,
        }
      }
      const baseSeq = Math.max(state.syncedSeq, 0)
      const tailMessages = [
        ...state.tailMessages,
        toAnchor(awaitingThread, baseSeq + 1),
        toAnchor(pendingThread, baseSeq + 2),
      ]
      await route.fulfill({
        response,
        json: taskThreadPrimaryBootstrapSchema.parse({
          ...state,
          tailMessages,
          taskThreads: [...state.taskThreads, awaitingThread, pendingThread],
          oldestLoadedSeq: tailMessages[0]!.seq,
          syncedSeq: tailMessages.at(-1)!.seq,
        }),
      })
    })

    await openDot(page, gateway)
    const primary = page.getByRole('main')

    // BUG-19: Header ActiveTasks badge lights up with orange awaiting_permission state
    const taskBar = page.locator('header .task-bar')
    await expect(taskBar).toBeVisible()
    await expect(taskBar).toHaveAttribute('data-status', 'awaiting_permission')
    if (!mobile) {
      await expect(taskBar).toContainText('待确认')
    }

    // BUG-18: awaiting_permission shields stale execution progress label ('正在执行终端命令检查状态。')
    const awaitingCard = primary.locator('.thread-anchor-card[data-status="awaiting_permission"]')
    await expect(awaitingCard).toBeVisible()
    await expect(awaitingCard).not.toContainText('正在执行终端命令检查状态。')

    // BUG-20: pending_start anchor preview preserves newlines & expands up to 6 lines
    const pendingPreview = primary.locator('.thread-anchor-card[data-status="pending_start"] .thread-anchor-preview')
    await expect(pendingPreview).toBeVisible()
    const previewMetrics = await pendingPreview.evaluate((el) => {
      const cs = getComputedStyle(el)
      return {
        whiteSpace: cs.whiteSpace,
        lineClamp: cs.webkitLineClamp,
        height: el.getBoundingClientRect().height,
        lineHeight: Number.parseFloat(cs.lineHeight) || 20,
      }
    })
    expect(previewMetrics.whiteSpace).toBe('pre-line')
    expect(previewMetrics.lineClamp).toBe('6')
    expect(previewMetrics.height).toBeGreaterThan(previewMetrics.lineHeight * 3.5)

    // BUG-23: Live stream shows content without duplicate primary typing indicators
    const input = primary.getByRole('textbox', { name: '任务', exact: true })
    await input.fill('流式调研')
    await primary.getByRole('button', { name: '发送', exact: true }).click()
    await gateway.waitForGate('stream-first', 12_000)
    await expect(primary.getByText('第一段调研摘要')).toBeVisible()
    await expect(primary.locator('.typing-bubble')).toHaveCount(0)
    await gateway.release('stream-first')
    await gateway.waitForGate('stream-second', 12_000)
    await gateway.release('stream-second')
    await expect(primary.getByText('第一段调研摘要，第二段结论。')).toBeVisible()
  })
})

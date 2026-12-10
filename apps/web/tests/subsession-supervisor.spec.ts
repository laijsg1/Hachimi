import { expect } from '@playwright/test'
import { taskThreadSchema } from '@hachimi/protocol'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.use({ routerEnabled: true, scenario: 'subsession-supervisor', workerSlots: 2 })

test('renders assistant subsession briefing in primary chat, resolves to viewed on visit, and renders delegated auto-reply bubble in subsession', async ({ page, gateway }) => {
  await openDot(page, gateway)
  const primary = page.getByRole('main')
  const pane = page.getByRole('region', { name: '子会话', exact: true })

  // 1. Trigger a milestone briefing bubble while user stays in primary chat
  const milestoneRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '交付里程碑：登录模块', title: '里程碑子任务' },
  })
  expect(milestoneRes.status).toBe(200)
  const milestoneThread = taskThreadSchema.parse((await milestoneRes.json()).taskThread)

  const milestoneBubble = primary.locator('article.thread-message[data-variant="assistant"]').filter({
    has: page.locator('button.thread-checkin-source', { hasText: '里程碑子任务' }),
  })
  await expect(milestoneBubble).toBeVisible({ timeout: 15_000 })
  await expect(milestoneBubble).toContainText('登录与权限模块开发自测完成，请验收。')
  await expect(primary.locator('.thread-checkin-card')).toHaveCount(0)
  await expect(milestoneBubble.getByRole('button', { name: '引用', exact: true })).toBeEnabled()
  await expect(milestoneBubble.getByRole('button', { name: '转入子会话', exact: true })).toHaveCount(0)

  // 2. Click source link -> jumps into subsession -> returning to primary & reload persists resolvedAtMs in SQLite
  await primary.getByRole('button', { name: '查看子会话 里程碑子任务' }).click()
  await expect(pane).toBeVisible()
  await expect(pane).toContainText('登录与权限模块已完成全部开发和自测，请验收。')

  await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect.poll(async () => {
    const res = await gateway.request('primary/bootstrap?taskThreadsV5=1')
    const boot = await res.json() as { tailMessages: Array<{ threadCheckin?: { threadSessionId: string; resolvedReason: string | null } }> }
    return boot.tailMessages.find((m) => m.threadCheckin?.threadSessionId === milestoneThread.sessionId)?.threadCheckin?.resolvedReason
  }, { timeout: 10_000 }).toBe('viewed')

  await page.reload()
  await waitForConnected(page)
  const reloadedRes = await gateway.request('primary/bootstrap?taskThreadsV5=1')
  const reloadedBoot = await reloadedRes.json() as { tailMessages: Array<{ threadCheckin?: { threadSessionId: string; resolvedReason: string | null } }> }
  expect(reloadedBoot.tailMessages.find((m) => m.threadCheckin?.threadSessionId === milestoneThread.sessionId)?.threadCheckin?.resolvedReason).toBe('viewed')

  // 3. Trigger auto-reply in a new subsession while user is on primary chat
  const autoReplyThreadRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '请问用什么包管理器', title: '包管理器子任务' },
  })
  expect(autoReplyThreadRes.status).toBe(200)
  const { taskThread } = await autoReplyThreadRes.json()
  const thread = taskThreadSchema.parse(taskThread)

  // Wait until delegated reply + follow-up worker reply have settled
  await expect.poll(async () => {
    const res = await gateway.request(`task-threads/${thread.sessionId}/messages?limit=10&taskThreadsV5=1`)
    const data = await res.json() as { messages: Array<{ text: string; autoReply?: unknown }> }
    return data.messages.some((m) => Boolean(m.autoReply)) && data.messages.some((m) => m.text.includes('已按 pnpm 完成依赖检查与构建验证'))
  }, { timeout: 15_000 }).toBe(true)

  // Open the subsession and verify delegated reply bubble renders cleanly
  await primary.getByRole('button', { name: '打开子会话 包管理器子任务' }).click()
  await expect(pane).toBeVisible()
  const autoReplyBubble = pane.locator('article.thread-message[data-variant="auto-reply"]')
  await expect(autoReplyBubble).toBeVisible()
  await expect(autoReplyBubble).toContainText('主助理已代回')
  await expect(autoReplyBubble).toContainText('依据已记录偏好：项目统一使用 pnpm')
  await expect(autoReplyBubble).toContainText('请使用 pnpm 执行安装和构建。')
  await expect(pane).toContainText('收到，已按 pnpm 完成依赖检查与构建验证。')
})

test('handles escalation briefing, 5-reply cap reset via subsession composer, and active-viewing suppression', async ({ page, gateway }) => {
  test.slow()
  await openDot(page, gateway)
  const primary = page.getByRole('main')
  const pane = page.getByRole('region', { name: '子会话', exact: true })

  // 1. Escalate decision briefing
  const escalateRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '请问架构方案', title: '架构决策子任务' },
  })
  expect(escalateRes.status).toBe(200)

  const escalateBubble = primary.locator('article.thread-message[data-variant="assistant"]').filter({
    has: page.locator('button.thread-checkin-source', { hasText: '架构决策子任务' }),
  })
  await expect(escalateBubble).toBeVisible({ timeout: 15_000 })
  await expect(escalateBubble).toContainText('数据库选型待你拍板：请决定使用 PostgreSQL 还是 SQLite。')

  // 2. 5-reply cap -> 6th turn forced escalation -> user reply in subsession resolves checkin
  const capRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '连续五轮确认', title: '连续代回子任务' },
  })
  expect(capRes.status).toBe(200)
  const capThread = taskThreadSchema.parse((await capRes.json()).taskThread)

  const capBubble = primary.locator('article.thread-message[data-variant="assistant"]').filter({
    has: page.locator('button.thread-checkin-source', { hasText: '连续代回子任务' }),
  })
  await expect(capBubble).toBeVisible({ timeout: 25_000 })
  await expect(capBubble).toContainText('连续代回已达上限，第六轮需你确认发布环境。')

  await capBubble.getByRole('button', { name: '查看子会话 连续代回子任务' }).click()
  await expect(pane).toBeVisible()

  const autoReplies = pane.locator('article.thread-message[data-variant="auto-reply"]')
  await expect(autoReplies).toHaveCount(5)
  await expect(autoReplies.nth(0)).toContainText('执行 pnpm lint。')
  await expect(autoReplies.nth(4)).toContainText('执行 pnpm verify。')
  await expect(pane).toContainText('第六轮：确认发布环境？')

  await pane.getByRole('textbox', { name: '任务', exact: true }).fill('我来拍板：先发 staging')
  await pane.getByRole('button', { name: '发送', exact: true }).click()
  await expect(pane).toContainText('收到，已部署至 staging。', { timeout: 15_000 })

  await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect.poll(async () => {
    const res = await gateway.request('primary/bootstrap?taskThreadsV5=1')
    const boot = await res.json() as { tailMessages: Array<{ threadCheckin?: { threadSessionId: string; resolvedAtMs: number | null; resolvedReason: string | null } }> }
    return boot.tailMessages.find((m) => m.threadCheckin?.threadSessionId === capThread.sessionId)?.threadCheckin?.resolvedAtMs
  }, { timeout: 10_000 }).not.toBeNull()

  // 3. Active-viewing suppression
  const activeRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '在场查看首轮', title: '在场子任务' },
  })
  expect(activeRes.status).toBe(200)
  const activeThread = taskThreadSchema.parse((await activeRes.json()).taskThread)

  await expect.poll(async () => {
    const res = await gateway.request(`task-threads/${activeThread.sessionId}/bootstrap?taskThreadsV5=1`)
    const boot = await res.json() as { taskThread: { status: string }; activeTasksTotal: number }
    return boot.activeTasksTotal === 0 && boot.taskThread.status === 'completed'
  }, { timeout: 15_000 }).toBe(true)

  const openActiveBtn = primary.getByRole('button', { name: '打开子会话 在场子任务' })
  await openActiveBtn.scrollIntoViewIfNeeded()
  await openActiveBtn.click()
  await expect(pane).toBeVisible()
  await expect(pane).toContainText('在场子会话已就绪。')

  await pane.getByRole('textbox', { name: '任务', exact: true }).fill('在场追问')
  await pane.getByRole('button', { name: '发送', exact: true }).click()
  await expect(pane).toContainText('在场追问完成，请问需要继续吗？', { timeout: 15_000 })

  await expect.poll(async () => {
    const res = await gateway.request(`task-threads/${activeThread.sessionId}/bootstrap?taskThreadsV5=1`)
    const boot = await res.json() as { taskThread: { status: string }; activeTasksTotal: number }
    return boot.activeTasksTotal === 0 && boot.taskThread.status === 'completed'
  }, { timeout: 15_000 }).toBe(true)

  // Supervisor jobs drain sequentially (FIFO); once a new background thread's briefing commits while
  // still viewing 在场子任务, the earlier supervisor job for 在场追问 is guaranteed to have settled.
  const probeRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '交付里程碑：抑制同步', title: '同步探针' },
  })
  expect(probeRes.status).toBe(200)
  await expect.poll(async () => {
    const res = await gateway.request('primary/bootstrap?taskThreadsV5=1')
    const snapshot = await res.json() as { tailMessages: Array<{ threadCheckin?: { threadTitle: string; summary: string } }> }
    return snapshot.tailMessages.some((m) => m.threadCheckin?.threadTitle === '同步探针')
  }, { timeout: 15_000 }).toBe(true)

  await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect(primary.locator('button.thread-checkin-source', { hasText: '同步探针' })).toBeVisible()
  await expect(primary.locator('article.thread-message', { hasText: '如果未被抑制就会汇报' })).toHaveCount(0)

  const bootRes = await gateway.request('primary/bootstrap?taskThreadsV5=1')
  const boot = await bootRes.json() as { tailMessages: Array<{ text: string }> }
  expect(boot.tailMessages.some((m) => m.text.includes('如果未被抑制就会汇报'))).toBe(false)
})

test.describe('subsession permission notice in primary chat', () => {
  test.use({ routerEnabled: false, scenario: 'browser-timeline', workerSlots: 2 })

  test('shows actionable pending approval card in primary chat, jumps to subsession, and marks handled after decision', async ({ page, gateway }) => {
    await openDot(page, gateway)
    const primary = page.getByRole('main')
    const pane = page.getByRole('region', { name: '子会话', exact: true })

    // Trigger a sub-session worker turn that requires human approval while the user stays in primary chat
    const created = await gateway.request('task-threads', {
      method: 'POST',
      body: { localId: crypto.randomUUID(), text: '拒绝确认测试', title: '待确认子任务' },
    })
    expect(created.status).toBe(200)
    const thread = taskThreadSchema.parse((await created.json()).taskThread)

    // Primary timeline receives a blocker TaskThreadCheckinCard without opening the Tasks drawer
    const card = primary.locator('.thread-checkin-card[data-category="blocker"]').filter({
      hasText: '待确认子任务',
    })
    await expect(card).toBeVisible({ timeout: 15_000 })
    await expect(card).toHaveAttribute('data-resolved', 'false')
    await expect(card).toContainText('阻塞需处理')
    await expect(card).toContainText('待处理')
    await expect(card).toContainText('需要操作确认：执行命令')

    // Clicking the card opens the target sub-session where the PermissionCard is rendered
    await card.getByRole('button', { name: '查看子会话 待确认子任务' }).click()
    await expect(pane).toBeVisible()
    const approval = pane.getByRole('group', { name: '操作确认' })
    await expect(approval).toBeVisible({ timeout: 15_000 })

    // Resolve the approval inside the sub-session
    await approval.getByRole('button', { name: '拒绝', exact: true }).click()
    await expect(approval).toHaveCount(0, { timeout: 15_000 })
    await expect(pane).toContainText('已拒绝，未执行操作。', { timeout: 15_000 })

    // Return to primary chat and verify the notice card transitioned to 已处理 and persists across reload
    await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
    await expect(card).toHaveAttribute('data-resolved', 'true', { timeout: 10_000 })
    await expect(card).toContainText('已处理')

    await page.reload()
    await waitForConnected(page)
    const reloadedCard = primary.locator('.thread-checkin-card[data-category="blocker"]').filter({
      hasText: '待确认子任务',
    })
    await expect(reloadedCard).toBeVisible({ timeout: 15_000 })
    await expect(reloadedCard).toHaveAttribute('data-resolved', 'true')
    await expect(reloadedCard).toContainText('已处理')

    // Confirm SQLite readback matches
    const bootRes = await gateway.request('primary/bootstrap?taskThreadsV5=1')
    const boot = await bootRes.json() as { tailMessages: Array<{ threadCheckin?: { threadSessionId: string; resolvedReason: string | null } }> }
    expect(boot.tailMessages.find((m) => m.threadCheckin?.threadSessionId === thread.sessionId)?.threadCheckin?.resolvedReason).toBe('replied')
  })
})

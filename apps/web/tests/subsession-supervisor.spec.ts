import { expect } from '@playwright/test'
import { taskThreadSchema } from '@hachimi/protocol'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.use({ scenario: 'subsession-supervisor', workerSlots: 2 })

test('renders checkin card in primary chat, resolves to viewed on visit, and renders delegated auto-reply bubble in subsession', async ({ page, gateway }) => {
  await openDot(page, gateway)
  const primary = page.getByRole('main')
  const pane = page.getByRole('region', { name: '子会话', exact: true })

  // 1. Trigger a milestone checkin card while user stays in primary chat
  const milestoneRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '交付里程碑：登录模块', title: '里程碑子任务' },
  })
  expect(milestoneRes.status).toBe(200)

  const checkinCard = primary.locator('.thread-checkin-card')
  await expect(checkinCard).toBeVisible({ timeout: 15_000 })
  await expect(checkinCard).toHaveAttribute('data-category', 'milestone')
  await expect(checkinCard).toHaveAttribute('data-resolved', 'false')
  await expect(checkinCard).toContainText('里程碑子任务')
  await expect(checkinCard).toContainText('阶段成果待验收')
  await expect(checkinCard).toContainText('待处理')
  await expect(checkinCard).toContainText('登录与权限模块开发自测完成，待验收')

  // 2. Click checkin card -> jumps into subsession -> returning to primary shows 已查看
  await primary.getByRole('button', { name: '查看子会话 里程碑子任务' }).click()
  await expect(pane).toBeVisible()
  await expect(pane).toContainText('登录与权限模块已完成全部开发和自测，请验收。')

  await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect(checkinCard).toHaveAttribute('data-resolved', 'true')
  await expect(checkinCard).toContainText('已查看')

  // Reload confirms resolved state persisted in SQLite
  await page.reload()
  await waitForConnected(page)
  await expect(primary.locator('.thread-checkin-card')).toHaveAttribute('data-resolved', 'true')
  await expect(primary.locator('.thread-checkin-card')).toContainText('已查看')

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
    const res = await gateway.request(`task-threads/${thread.sessionId}/messages?limit=10&taskThreadsV4=1`)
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

test('handles stage-2 escalate fallback, 2-reply cap reset via subsession composer, and active-viewing suppression', async ({ page, gateway }) => {
  await openDot(page, gateway)
  const primary = page.getByRole('main')
  const pane = page.getByRole('region', { name: '子会话', exact: true })

  // 1. Stage 2 escalate fallback
  const escalateRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '请问架构方案', title: '架构决策子任务' },
  })
  expect(escalateRes.status).toBe(200)

  const escalateCard = primary.locator('.thread-checkin-card').filter({ hasText: '数据库选型待你拍板' })
  await expect(escalateCard).toBeVisible({ timeout: 15_000 })
  await expect(escalateCard).toHaveAttribute('data-category', 'decision')
  await expect(escalateCard).toHaveAttribute('data-resolved', 'false')
  await expect(escalateCard).toContainText('待你拍板')
  await expect(escalateCard).toContainText('待处理')
  await expect(escalateCard).toContainText('数据库选型待你拍板')

  // 2. 2-reply cap -> 3rd turn forced escalation -> user reply in subsession resolves card
  const capRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '连续三轮确认', title: '连续代回子任务' },
  })
  expect(capRes.status).toBe(200)

  const capCard = primary.locator('.thread-checkin-card').filter({ hasText: '第三轮需确认发布环境' })
  await expect(capCard).toBeVisible({ timeout: 20_000 })
  await expect(capCard).toHaveAttribute('data-category', 'decision')
  await expect(capCard).toHaveAttribute('data-resolved', 'false')

  await capCard.getByRole('button', { name: '查看子会话 连续代回子任务' }).click()
  await expect(pane).toBeVisible()

  const autoReplies = pane.locator('article.thread-message[data-variant="auto-reply"]')
  await expect(autoReplies).toHaveCount(2)
  await expect(autoReplies.nth(0)).toContainText('执行 pnpm lint。')
  await expect(autoReplies.nth(1)).toContainText('执行 pnpm test。')
  await expect(pane).toContainText('第三轮：确认发布环境？')

  await pane.getByRole('textbox', { name: '任务', exact: true }).fill('我来拍板：先发 staging')
  await pane.getByRole('button', { name: '发送', exact: true }).click()
  await expect(pane).toContainText('收到，已部署至 staging。', { timeout: 15_000 })

  await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect(capCard).toHaveAttribute('data-resolved', 'true')
  await expect(capCard).toContainText(/已查看|已处理/)

  // 3. Active-viewing suppression
  const activeRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '在场查看首轮', title: '在场子任务' },
  })
  expect(activeRes.status).toBe(200)
  const activeThread = taskThreadSchema.parse((await activeRes.json()).taskThread)

  await expect.poll(async () => {
    const res = await gateway.request(`task-threads/${activeThread.sessionId}/bootstrap?taskThreadsV4=1`)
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
    const res = await gateway.request(`task-threads/${activeThread.sessionId}/bootstrap?taskThreadsV4=1`)
    const boot = await res.json() as { taskThread: { status: string }; activeTasksTotal: number }
    return boot.activeTasksTotal === 0 && boot.taskThread.status === 'completed'
  }, { timeout: 15_000 }).toBe(true)

  // Supervisor jobs drain sequentially (FIFO); once a new background thread's checkin commits while
  // still viewing 在场子任务, the earlier supervisor job for 在场追问 is guaranteed to have settled.
  const probeRes = await gateway.request('task-threads', {
    method: 'POST',
    body: { localId: crypto.randomUUID(), text: '交付里程碑：抑制同步', title: '同步探针' },
  })
  expect(probeRes.status).toBe(200)
  await expect.poll(async () => {
    const res = await gateway.request('primary/bootstrap?taskThreadsV4=1')
    const snapshot = await res.json() as { tailMessages: Array<{ threadCheckin?: { threadTitle: string; summary: string } }> }
    return snapshot.tailMessages.some((m) => m.threadCheckin?.threadTitle === '同步探针')
  }, { timeout: 15_000 }).toBe(true)

  await pane.getByRole('button', { name: '返回主对话', exact: true }).click()
  await expect(primary.locator('.thread-checkin-card', { hasText: '同步探针' })).toBeVisible()
  await expect(primary.locator('.thread-checkin-card', { hasText: '如果未被抑制就会弹卡' })).toHaveCount(0)

  const bootRes = await gateway.request('primary/bootstrap?taskThreadsV4=1')
  const boot = await bootRes.json() as { tailMessages: Array<{ threadCheckin?: { summary: string } }> }
  expect(boot.tailMessages.some((m) => m.threadCheckin?.summary.includes('如果未被抑制就会弹卡'))).toBe(false)
})

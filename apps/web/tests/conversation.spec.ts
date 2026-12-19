import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { primaryBootstrapSchema, primaryTasksResponseSchema, messageV2Schema } from '@hachimi/protocol'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const privateToolFields = /web-reader|private-tool-json-9c56|toolCallId|rawInput|opaque-once-92/u
const approvals = (page: Page) => page.getByRole('group', { name: '操作确认' })
const messages = (page: Page) => page.getByRole('list', { name: '消息' })
const tasks = (page: Page) => page.getByRole('button', { name: /^后台进行中/u })
const taskDrawer = (page: Page) => page.getByRole('dialog', { name: '任务与子会话' })

async function sendTask(page: Page, text: string) {
  await page.getByRole('textbox', { name: '任务' }).fill(text)
  await page.getByRole('button', { name: '发送' }).click()
  await expect(messages(page).getByText(text, { exact: true })).toBeVisible()
}

test.describe('审批与恢复', () => {
  test.use({ scenario: 'dot-approval' })

  test('两页审批实时收敛，显示任务上下文和最终 Markdown', async ({ page, context, gateway }, info) => {
    await openDot(page, gateway)
    await sendTask(page, '请整理公开网页资料')
    const receipt = messages(page).getByRole('article').filter({ hasText: '好的，我来处理一下。' })
    await expect(receipt).toBeVisible()
    await expect(messages(page)).not.toContainText('任务已入队')
    await expect(receipt).toHaveAttribute('data-variant', 'assistant')
    await expect(receipt.locator('.thread-bubble')).toHaveCSS('background-color', 'rgb(242, 242, 244)')
    await expect(receipt.getByRole('button', { name: '复制' })).toHaveCount(0)
    const receiptBox = await receipt.locator('.thread-bubble').boundingBox()
    const timeline = await messages(page).boundingBox()
    expect(receiptBox?.x).toBe(timeline?.x)
    expect(timeline?.width).toBeLessThanOrEqual(1080)
    await gateway.waitForGate('before_dot_permission')
    await expect(page.locator('.task-capsule')).toHaveCount(0)
    await tasks(page).click()
    const drawer = taskDrawer(page)
    await expect(drawer.getByText('正在读取网页内容。')).toBeVisible()
    await expect(drawer.getByText(/[1-9]\d* 秒/u)).toBeVisible()
    await page.screenshot({ path: info.outputPath('running.png') })
    await drawer.getByRole('button', { name: '关闭' }).click()

    const peer = await context.newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    await expect(messages(peer).getByText('请整理公开网页资料')).toBeVisible()
    await gateway.release('before_dot_permission')
    for (const tab of [page, peer]) {
      await expect(approvals(tab)).toContainText('需要你的确认')
      await expect(approvals(tab)).toContainText('执行命令')
      await expect(approvals(tab)).toContainText('请整理公开网页资料')
      await expect(approvals(tab).getByRole('button', { name: '本会话同类允许' })).toBeVisible()
      await expect(approvals(tab).getByRole('button', { name: '拒绝' })).toBeVisible()
      await expect(approvals(tab).getByRole('button', { name: '取消' })).toHaveCount(0)
      await expect(tab.locator('body')).not.toContainText(privateToolFields)
    }
    await page.screenshot({ path: info.outputPath('approval.png') })

    const response = page.waitForResponse((candidate) =>
      candidate.request().method() === 'POST' && new URL(candidate.url()).pathname.endsWith('/resolve'))
    await approvals(page).getByRole('button', { name: '允许执行' }).click()
    const resolved = await response
    expect(resolved.ok()).toBe(true)
    expect(resolved.request().postDataJSON()).toEqual({ outcome: 'selected', optionId: 'opaque-once-92' })
    await gateway.waitForGate('before_dot_reply')
    await expect(approvals(page)).toHaveCount(0)
    await expect(approvals(peer)).toHaveCount(0)
    await gateway.release('before_dot_reply')
    for (const tab of [page, peer]) {
      await expect(tab.getByRole('heading', { name: '研究完成' })).toBeVisible()
      await expect(tab.locator('strong').filter({ hasText: /^两条资料$/u })).toBeVisible()
      await expect(tab.getByRole('link', { name: '示例来源' })).toHaveAttribute('href', 'https://example.test/report')
      await expect(tasks(tab)).toHaveCount(0)
    }
    expect(await gateway.effects()).toBe('submit-once\n')
    await page.screenshot({ path: info.outputPath('result.png') })
  })

  test('会话级审批派发后，待核对回执仍在网关，聊天隐藏该提示', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    await sendTask(page, '本会话审批测试')
    const card = approvals(page)
    await expect(card.getByRole('button', { name: '允许执行' })).toBeVisible()
    const response = page.waitForResponse((candidate) =>
      candidate.request().method() === 'POST' && new URL(candidate.url()).pathname.endsWith('/resolve'))
    await card.getByRole('button', { name: '本会话同类允许' }).click()
    const resolved = await response
    expect(resolved.ok()).toBe(true)
    expect(resolved.request().postDataJSON()).toEqual({ outcome: 'selected', optionId: 'session' })
    await gateway.waitForGate('session-allow-dispatched')
    const receipt = page.getByText('外部操作结果待核对 · 后台命令', { exact: true })
    const pending = async () => primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json()).pendingReceipts
    await expect.poll(pending).toEqual([expect.objectContaining({ status: 'dispatched_unknown', targetSummary: '后台命令' })])
    await expect(receipt).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('receipt-hidden-live.png') })
    await gateway.restart()
    await page.reload()
    await waitForConnected(page)
    await expect(card).toHaveCount(0)
    expect(await pending()).toHaveLength(1)
    await expect(receipt).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('receipt-hidden-after-restart.png') })
  })

  test('重连从旧同步游标补拉，保留主对话并收起过期审批', async ({ page, gateway }, info) => {
    const ws = page.waitForEvent('websocket', (socket) => new URL(socket.url()).pathname === '/ws')
    await openDot(page, gateway)
    expect(new URL((await ws).url()).searchParams.get('protocol')).toBe('2')
    await expect(page.getByRole('button', { name: '新建会话' })).toHaveCount(0)
    await expect(tasks(page)).toHaveCount(0)
    await sendTask(page, '重启前核对外部网页')
    await gateway.waitForGate('before_dot_permission')
    await gateway.release('before_dot_permission')
    await expect(approvals(page)).toBeVisible()
    await page.screenshot({ path: info.outputPath('before-restart.png') })
    const restored = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.ok() && url.pathname === '/api/primary/messages' && url.searchParams.get('after_seq') === '2'
    })
    await gateway.restart()
    const replay = await (await restored).json() as { messages: unknown }
    expect(messageV2Schema.array().parse(replay.messages)).toEqual([
      expect.objectContaining({ seq: 3, kind: 'system_notice', text: expect.stringContaining('无法确认上一轮是否完成') }),
    ])
    await waitForConnected(page)
    await expect(page.getByText(/执行已中断，无法确认上一轮是否完成/u)).toBeVisible()
    await expect(approvals(page)).toHaveCount(0)
    await expect(tasks(page)).toHaveCount(0)
    const notice = messages(page).getByRole('article').filter({ hasText: /执行已中断，无法确认上一轮是否完成/u })
    await expect(notice.getByRole('button', { name: '复制' })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('interrupted.png') })
    await page.reload()
    await waitForConnected(page)
    await expect(messages(page).getByText('重启前核对外部网页')).toHaveCount(1)
    await expect(page.getByText(/执行已中断，无法确认上一轮是否完成/u)).toBeVisible()
  })
})

test.describe('并发任务', () => {
  test.use({ scenario: 'workbench-ui', workerSlots: 2 })

  test('后台任务并行时继续输入，按任务代次停止与插话', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    await expect(tasks(page)).toHaveCount(0)
    await sendTask(page, '任务甲')
    await gateway.waitForGate('workbench_a')
    await expect(page.getByRole('textbox', { name: '任务' })).toBeEditable()
    await sendTask(page, '任务乙')
    await gateway.waitForGate('workbench_b')
    const mobile = info.project.name.includes('iPhone') || Boolean(info.project.use.isMobile)
    await expect(tasks(page)).toHaveText(mobile ? '2' : /后台进行中.*2/u)
    await expect(page.locator('.task-capsule')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('concurrent.png') })
    await tasks(page).click()
    const drawer = taskDrawer(page)
    const a = drawer.getByRole('region', { name: '任务甲' })
    const b = drawer.getByRole('region', { name: '任务乙' })
    await expect(a).toContainText('执行中')
    await expect(b).toContainText('执行中')
    await page.screenshot({ path: info.outputPath('concurrent-drawer.png') })

    const idA = await a.getAttribute('data-task-id')
    const idB = await b.getAttribute('data-task-id')
    const generationA = Number(await a.getAttribute('data-generation'))
    const generationB = Number(await b.getAttribute('data-generation'))
    const stop = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/primary/turns/' + idA + '/cancel')
    await a.getByRole('button', { name: '停止', exact: true }).click()
    const stopped = await stop
    expect(stopped.status()).toBe(202)
    expect(stopped.request().postDataJSON()).toEqual({ expectedGeneration: generationA })
    await expect(a).toHaveCount(0)
    await expect(b).toContainText('执行中')

    await b.getByRole('button', { name: '插话', exact: true }).click()
    await b.getByRole('textbox', { name: '插话内容' }).fill('仅保留摘要')
    const steer = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/primary/turns/' + idB + '/steer')
    await b.getByRole('button', { name: '提交插话' }).click()
    const steered = await steer
    expect(steered.status()).toBe(202)
    expect(steered.request().postDataJSON()).toEqual({ expectedGeneration: generationB, instruction: '仅保留摘要' })
    await drawer.getByRole('button', { name: '关闭' }).click()
    await expect(messages(page).getByText('改向后的摘要')).toBeVisible()
    await expect(tasks(page)).toHaveCount(0)
    const { tasks: final } = primaryTasksResponseSchema.parse(await (await gateway.request('primary/tasks')).json())
    expect(final.find(({ id }) => id === idA)?.executionStatus).toBe('cancelled')
    expect(final.find(({ id }) => id === idB)?.executionStatus).toBe('cancelled')
    expect(final.some((task) => task.generation === generationB + 1 && task.executionStatus === 'completed')).toBe(true)
    await page.screenshot({ path: info.outputPath('steered.png') })
  })
})

test.describe('审批结果与任务回包', () => {
  test.use({ scenario: 'browser-timeline' })

  test('拒绝 Dot 审批时不显示冗余取消按钮，执行器收到对应结果且不产生外部回执', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    await sendTask(page, '拒绝确认测试')
    const card = approvals(page)
    await expect(card).toContainText('后台命令')
    await expect(card.getByRole('button', { name: '取消' })).toHaveCount(0)
    const response = page.waitForResponse((candidate) =>
      candidate.request().method() === 'POST' && new URL(candidate.url()).pathname.endsWith('/resolve'))
    await card.getByRole('button', { name: '拒绝', exact: true }).click()
    const resolved = await response
    expect(resolved.status()).toBe(200)
    expect(resolved.request().postDataJSON()).toEqual({ outcome: 'selected', optionId: 'opaque-reject' })
    await expect(card).toHaveCount(0)
    await expect(messages(page).getByText('已拒绝，未执行操作。', { exact: true })).toBeVisible()
    await expect(page.getByText(/外部操作结果待核对/u)).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('approval-rejected.png') })
  })

  test('并发请求的预览和终稿按时间顺序展示并标注原请求，刷新后顺序一致', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    const first = '流式调研 ' + info.testId.slice(-6)
    const second = '查询历史后继续 ' + info.testId.slice(-6)
    await sendTask(page, first)
    await gateway.waitForGate('stream-first')
    const partial = '第一段调研摘要'
    const live = page.getByRole('status', { name: '助手正在回复' }).filter({ hasText: partial })
    await expect(live).toHaveText(partial)
    await expect(live).toHaveAccessibleDescription('')
    await sendTask(page, second)
    const list = messages(page)
    await expect(list.locator('[data-variant="user"]')).toHaveText([first, second])
    const preview = list.locator('[data-live-preview] .thread-message').filter({ has: live })
    await expect(preview.getByLabel('引用的消息')).toHaveText(first)
    await expect(preview.getByLabel('引用的消息')).toBeVisible()
    await expect(live).toHaveAccessibleDescription(first)
    await expect(live).toHaveText(partial)
    await expect(list.locator('time')).toHaveCount(1)
    await page.screenshot({ path: info.outputPath('concurrent-preview.png') })
    await gateway.release('stream-first')
    await gateway.waitForGate('stream-second')
    const final = '第一段调研摘要，第二段结论。'
    await expect(live).toHaveText(final)
    await gateway.release('stream-second')
    await expect(live).toHaveCount(0)
    await expect(list.locator('li[data-message-id]').getByText('最新回合已完成', { exact: true })).toBeVisible()
    await expect(list.locator('li[data-live-preview]')).toHaveCount(0)
    const rows = list.getByRole('listitem')
    const later = rows.filter({ has: page.locator('[data-variant="user"]').getByText(second, { exact: true }) })
    const reply = rows.filter({ has: page.getByText(final, { exact: true }) })
    async function checkFinalTimeline() {
      await expect(later).toBeVisible()
      await expect(reply.getByLabel('引用的消息')).toHaveText(first)
      await expect(later.or(reply).last()).toContainText(final)
      const seqs = await rows.evaluateAll((items) => items.map((item) => Number(item.getAttribute('data-message-seq'))))
      expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b))
      return seqs
    }
    const originalSeqs = await checkFinalTimeline()
    await page.reload()
    await waitForConnected(page)
    expect(await checkFinalTimeline()).toEqual(originalSeqs)
    await page.screenshot({ path: info.outputPath('concurrent-restored.png') })
  })

  test('助手逐段显示执行器输出，完成后收敛为一条消息，失败后显示系统通知', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    const first = '第一段调研摘要'
    const final = first + '，第二段结论。'
    const live = page.getByRole('status', { name: '助手正在回复' })
    await sendTask(page, '流式调研')
    await gateway.waitForGate('stream-first')
    await expect(live).toHaveText(first)
    await expect(messages(page).getByRole('article').getByText(final, { exact: true })).toHaveCount(0)
    await expect(tasks(page)).toBeVisible()
    await page.screenshot({ path: info.outputPath('assistant-stream-first.png') })
    await gateway.release('stream-first')
    await gateway.waitForGate('stream-second')
    await expect(live).toHaveText(final)
    await expect(messages(page).getByRole('article').getByText(final, { exact: true })).toHaveCount(0)
    await expect(tasks(page)).toBeVisible()
    await page.screenshot({ path: info.outputPath('assistant-stream-second.png') })
    await gateway.release('stream-second')
    await expect(live).toHaveCount(0)
    await expect(messages(page).getByText(final, { exact: true })).toHaveCount(1)
    await expect(tasks(page)).toHaveCount(0)

    await sendTask(page, '触发失败任务')
    await gateway.waitForGate('stream-failure')
    await expect(live).toHaveText('尚未完成的结果')
    await gateway.release('stream-failure')
    const reason = '上游模型限流，请稍后重试'
    const notice = messages(page).locator('article[data-variant="notice"]').filter({ hasText: reason })
    await expect(notice).toBeVisible()
    await expect(messages(page).getByText('尚未完成的结果', { exact: true })).toHaveCount(0)
    await expect(live).toHaveCount(0)
    await expect(tasks(page)).toHaveCount(0)
    const { tasks: rows } = primaryTasksResponseSchema.parse(await (await gateway.request('primary/tasks')).json())
    expect(rows).toContainEqual(expect.objectContaining({ source: 'worker', executionStatus: 'failed', reason }))
    await page.screenshot({ path: info.outputPath('assistant-failed-notice.png') })
  })
})

test.describe('后台进度时间线', () => {
  test.use({ scenario: 'timeline-progress' })

  test('进度只显示在任务抽屉，长短任务时间线均保留开场和结果', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    const timeline = () => page.locator('ol.thread-list article')
    await sendTask(page, '请查一下早间资讯')
    await expect(timeline().nth(1)).toHaveText('好的，我来处理一下。')
    const steps = [
      ['progress-search', '正在检索网页资料。'],
      ['progress-read', '正在读取工作区文件整理内容。'],
      ['progress-write', '正在整理并写入报告文件。'],
    ] as const
    await tasks(page).click()
    const drawer = taskDrawer(page)
    for (const [gate, summary] of steps) {
      await gateway.waitForGate(gate)
      await expect(drawer.getByText(summary, { exact: true })).toBeVisible()
      await expect(timeline()).toHaveCount(2)
      if (gate === 'progress-write') await page.screenshot({ path: info.outputPath('progress-in-drawer.png') })
      await gateway.release(gate)
    }
    await gateway.waitForGate('progress-end')
    await drawer.getByRole('button', { name: '关闭' }).click()
    await expect(timeline()).toHaveCount(2)
    await expect(messages(page)).not.toContainText(/private-(?:path|query|report)/u)
    await gateway.release('progress-end')
    await expect(timeline().last()).toContainText('资讯整理完成')
    await expect(timeline()).toHaveCount(3)
    await sendTask(page, '请翻译早上好')
    await expect(timeline().last()).toContainText('Good morning')
    await expect(timeline()).toHaveCount(6)
    await expect(timeline().nth(4)).toHaveText('好的，我来处理一下。')
    await page.screenshot({ path: info.outputPath('timeline-long-and-short-complete.png') })
  })
})

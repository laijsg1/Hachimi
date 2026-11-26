import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { primaryTasksResponseSchema, messageV2Schema } from '@hachimi/protocol'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const privateToolFields = /web-reader|private-tool-json-9c56|toolCallId|rawInput|opaque-once-92/u
const approvals = (page: Page) => page.getByRole('group', { name: '操作确认' })
const messages = (page: Page) => page.getByRole('list', { name: '消息' })
const tasks = (page: Page) => page.getByRole('region', { name: '后台进行中' })

async function sendTask(page: Page, text: string) {
  await page.getByRole('textbox', { name: '任务' }).fill(text)
  await page.getByRole('button', { name: '发送' }).click()
  await expect(messages(page).getByText(text, { exact: true })).toBeVisible()
}

test.describe('审批与恢复', () => {
  test.use({ scenario: 'dot-approval' })

  test('两页审批实时收敛，显示任务上下文和最终 Markdown', async ({ page, context, gateway }, info) => {
    await openDot(page, gateway.url)
    await sendTask(page, '请整理公开网页资料')
    const receipt = messages(page).getByRole('article').filter({ hasText: '已收到，任务已入队。' })
    await expect(receipt).toBeVisible()
    await expect(receipt.getByRole('button', { name: '复制' })).toHaveCount(0)
    const receiptBox = await receipt.locator('.thread-bubble').boundingBox()
    const timeline = await messages(page).boundingBox()
    expect(receiptBox?.x).toBe(timeline?.x)
    expect(timeline?.width).toBeLessThanOrEqual(780)
    await gateway.waitForGate('before_dot_permission')
    await expect(tasks(page).getByText('正在查阅网页与资料…')).toBeVisible()
    await expect(tasks(page).getByText(/[1-9]\d* 秒/u)).toBeVisible()
    await page.screenshot({ path: info.outputPath('running.png') })

    const peer = await context.newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    await expect(messages(peer).getByText('请整理公开网页资料')).toBeVisible()
    await gateway.release('before_dot_permission')
    for (const tab of [page, peer]) {
      await expect(approvals(tab)).toContainText('访问网页')
      await expect(approvals(tab)).toContainText('请整理公开网页资料')
      await expect(approvals(tab).getByRole('button', { name: '拒绝' })).toBeVisible()
      await expect(approvals(tab).getByRole('button', { name: '取消' })).toBeVisible()
      await expect(tab.locator('body')).not.toContainText(privateToolFields)
    }
    await page.screenshot({ path: info.outputPath('approval.png') })

    const response = page.waitForResponse((candidate) =>
      candidate.request().method() === 'POST' && new URL(candidate.url()).pathname.endsWith('/resolve'))
    await approvals(page).getByRole('button', { name: '允许一次' }).click()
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

  test('重连从旧同步游标补拉，保留主对话并收起过期审批', async ({ page, gateway }, info) => {
    const ws = page.waitForEvent('websocket', (socket) => new URL(socket.url()).pathname === '/ws')
    await openDot(page, gateway.url)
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
      expect.objectContaining({ seq: 3, kind: 'system_notice', text: expect.stringContaining('外部结果需要人工核对') }),
    ])
    await waitForConnected(page)
    await expect(page.getByText(/执行已隔离，外部结果需要人工核对/u)).toBeVisible()
    await expect(approvals(page)).toHaveCount(0)
    await expect(tasks(page)).toHaveCount(0)
    const notice = messages(page).getByRole('article').filter({ hasText: /执行已隔离，外部结果需要人工核对/u })
    await expect(notice.getByRole('button', { name: '复制' })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('interrupted.png') })
    await page.reload()
    await waitForConnected(page)
    await expect(messages(page).getByText('重启前核对外部网页')).toHaveCount(1)
    await expect(page.getByText(/执行已隔离，外部结果需要人工核对/u)).toBeVisible()
  })
})

test.describe('并发任务', () => {
  test.use({ scenario: 'workbench-ui', workerSlots: 2 })

  test('后台任务并行时继续输入，按任务代次停止与插话', async ({ page, gateway }, info) => {
    await openDot(page, gateway.url)
    await expect(tasks(page)).toHaveCount(0)
    await sendTask(page, '任务甲')
    await gateway.waitForGate('workbench_a')
    await expect(page.getByRole('textbox', { name: '任务' })).toBeEditable()
    await sendTask(page, '任务乙')
    await gateway.waitForGate('workbench_b')
    const a = tasks(page).getByRole('region', { name: '任务甲' })
    const b = tasks(page).getByRole('region', { name: '任务乙' })
    await expect(a).toContainText('执行中')
    await expect(b).toContainText('执行中')
    await page.screenshot({ path: info.outputPath('concurrent.png') })
    await tasks(page).getByRole('button', { name: '查看全部 2 项' }).click()
    const drawer = page.getByRole('dialog', { name: '后台任务' })
    await expect(drawer.getByRole('region', { name: '任务甲' })).toBeVisible()
    await expect(drawer.getByRole('region', { name: '任务乙' })).toBeVisible()
    await drawer.getByRole('button', { name: '关闭' }).click()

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
    await expect(messages(page).getByText('改向后的摘要')).toBeVisible()
    await expect(tasks(page)).toHaveCount(0)
    const { tasks: final } = primaryTasksResponseSchema.parse(await (await gateway.request('primary/tasks')).json())
    expect(final.find(({ id }) => id === idA)?.executionStatus).toBe('cancelled')
    expect(final.find(({ id }) => id === idB)?.executionStatus).toBe('cancelled')
    expect(final.some((task) => task.generation === generationB + 1 && task.executionStatus === 'completed')).toBe(true)
    await page.screenshot({ path: info.outputPath('steered.png') })
  })
})

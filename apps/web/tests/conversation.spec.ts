import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const privateToolFields = /web-reader|private-tool-json-9c56|toolCallId|rawInput|opaque-once-92/u

function permissionCard(page: Page) {
  return page.getByRole('group', { name: '操作确认' })
}

async function sendTask(page: Page, text: string) {
  await page.getByRole('textbox', { name: '任务' }).fill(text)
  await page.getByRole('button', { name: '发送' }).click()
  await expect(page.getByRole('list', { name: '消息' }).getByText(text, { exact: true })).toBeVisible()
}

async function expectClean(page: Page) {
  await expect(page.locator('body')).not.toContainText(privateToolFields)
}

test.describe('Dot 审批与恢复', () => {
  test.describe.configure({ timeout: 50000 })
  test.use({ scenario: 'dot-approval' })

  test('双标签审批实时收敛，呼吸态、心跳和最终 Markdown 都保持简洁', async ({ page, context, gateway }, info) => {
    await openDot(page, gateway.url)
    await sendTask(page, '请整理公开网页资料')
    await gateway.waitForGate('before_dot_permission')

    const progress = page.getByRole('status', { name: '任务进度' })
    await expect(progress).toContainText('正在查阅网页与资料…')
    await expect(progress.locator('.dot-shimmer')).toHaveCSS('animation-name', 'shimmer')
    await expect(progress.locator('[aria-hidden="true"]')).toHaveCSS('animation-name', 'pulse-dot')
    await expectClean(page)
    await page.screenshot({ path: info.outputPath('working.png') })
    await expect(progress).toContainText(/仍在后台处理中 · \d+s/u, { timeout: 22000 })

    const peer = await context.newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    await expect(peer.getByRole('list', { name: '消息' }).getByText('请整理公开网页资料')).toBeVisible()
    await gateway.release('before_dot_permission')
    await expect(permissionCard(page)).toBeVisible()
    await expect(permissionCard(peer)).toBeVisible()
    await expect(permissionCard(page)).toContainText('访问网页')
    await expect(permissionCard(page).getByRole('button', { name: '拒绝' })).toBeVisible()
    await expect(permissionCard(page).getByRole('button', { name: '取消' })).toBeVisible()
    await expectClean(page)
    await expectClean(peer)
    await page.screenshot({ path: info.outputPath('approval.png') })

    const response = page.waitForResponse((candidate) =>
      candidate.request().method() === 'POST' && new URL(candidate.url()).pathname.endsWith('/resolve'))
    await permissionCard(page).getByRole('button', { name: '允许一次' }).click()
    const resolved = await response
    expect(resolved.ok()).toBe(true)
    expect(resolved.request().postDataJSON()).toEqual({ outcome: 'selected', optionId: 'opaque-once-92' })
    await gateway.waitForGate('before_dot_reply')
    await expect(permissionCard(page)).toHaveCount(0)
    await expect(permissionCard(peer)).toHaveCount(0)
    await expect(peer.getByRole('heading', { name: '研究完成' })).toHaveCount(0)

    await gateway.release('before_dot_reply')
    for (const tab of [page, peer]) {
      await expect(tab.getByRole('heading', { name: '研究完成' })).toBeVisible()
      await expect(tab.locator('strong').filter({ hasText: /^两条资料$/u })).toBeVisible()
      await expect(tab.getByRole('link', { name: '示例来源' })).toHaveAttribute('href', 'https://example.test/report')
      await expect(tab.getByRole('button', { name: '停止', exact: true })).toHaveCount(0)
      await expectClean(tab)
    }
    expect(await gateway.effects()).toBe('submit-once\n')
    await page.screenshot({ path: info.outputPath('result.png') })
  })

  test('重启后主动补拉快照与增量消息，显示诚实中断并移除旧审批', async ({ page, gateway }, info) => {
    await openDot(page, gateway.url)
    if (info.project.use.isMobile) await page.getByRole('button', { name: '打开会话列表' }).click()
    await page.getByRole('button', { name: '新建会话' }).click()
    await expect(page.locator('main header').getByText('新会话', { exact: true })).toBeVisible()
    const waitForRead = (matches: (url: URL) => boolean) => page.waitForResponse((response) =>
      response.ok() && response.request().method() === 'GET' && matches(new URL(response.url())))
    const initialList = waitForRead((url) => url.pathname === '/api/sessions' && url.searchParams.get('changed_since') === '0')
    await page.reload()
    await initialList
    await waitForConnected(page)
    await sendTask(page, '重启前核对外部网页')
    await gateway.waitForGate('before_dot_permission')
    await gateway.release('before_dot_permission')
    await expect(permissionCard(page)).toBeVisible()
    await page.screenshot({ path: info.outputPath('before-restart.png') })

    const restored = Promise.all([
      waitForRead((url) => url.pathname.endsWith('/snapshot')),
      waitForRead((url) => url.pathname === '/api/sessions' && Number(url.searchParams.get('changed_since')) > 0),
      waitForRead((url) => url.pathname.endsWith('/messages') && url.searchParams.get('after_seq') === '1'),
    ])
    await gateway.restart()
    await restored
    await waitForConnected(page)
    await expect(page.getByText('执行中断，外部结果待核对', { exact: true })).toBeVisible()
    await expect(permissionCard(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: '停止', exact: true })).toHaveCount(0)
    await expect(page.getByRole('list', { name: '消息' }).getByRole('listitem')).toHaveCount(1)
    await expectClean(page)
    await page.screenshot({ path: info.outputPath('interrupted.png') })
  })
})

test.describe('Dot 停止', () => {
  test.use({ scenario: 'dot-stop' })

  test('随时停止挂起中的任务并收起进度', async ({ page, gateway }, info) => {
    await openDot(page, gateway.url)
    await sendTask(page, '启动一个挂起任务')
    await gateway.waitForGate('dot_hang')
    await gateway.release('dot_hang')
    await expect(page.getByRole('status', { name: '任务进度' })).toBeVisible()

    const cancellation = page.waitForResponse((response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/cancel'))
    await page.getByRole('button', { name: '停止', exact: true }).click()
    expect((await cancellation).status()).toBe(202)
    await expect(page.getByText('任务已停止', { exact: true })).toBeVisible()
    await expect(page.getByRole('status', { name: '任务进度' })).toHaveCount(0)
    await expect(permissionCard(page)).toHaveCount(0)
    await expect(page.getByRole('list', { name: '消息' }).getByRole('listitem')).toHaveCount(1)
    await expect(page.locator('body')).not.toContainText(/internal-stop-tool|内部参数/u)
    await page.screenshot({ path: info.outputPath('stopped.png') })
  })
})

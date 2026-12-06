import { expect } from '@playwright/test'
import type { Locator, Page, WebSocketRoute } from '@playwright/test'
import { primaryMessageResponseSchema, routineSchema, taskPanelResponseSchema, taskThreadSchema } from '@hachimi/protocol'
import { seedTaskPanelOverflow } from '../../../tools/hachimi-ctl/tests/support/seed-task-panel.ts'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'

test.use({ routerEnabled: true, workerSlots: 2, scenario: 'task-panel' })
test.describe.configure({ timeout: 85_000 })

const bar = (page: Page) => page.getByRole('button', { name: /^后台进行中/u })
const drawer = (page: Page) => page.getByRole('dialog', { name: '任务与子会话' })
const taskRows = (page: Page) => drawer(page).locator('[data-task-id]')

async function submit(scope: Page | Locator, text: string) {
  await scope.getByRole('textbox', { name: '任务', exact: true }).fill(text)
  await scope.getByRole('button', { name: '发送', exact: true }).click()
}

async function queueRoutine(gateway: Gateway, name: string) {
  const response = await gateway.request('routines', { method: 'POST', body: {
    name, expression: '0 9 * * *', timeZone: 'UTC', prompt: '面板例程检查 ' + name,
  } })
  expect(response.status).toBe(201)
  const routine = routineSchema.parse(await response.json())
  expect((await gateway.request('routines/' + routine.id + '/run-now', {
    method: 'POST', body: { idempotencyKey: crypto.randomUUID() },
  })).status).toBe(200)
}

async function panel(gateway: Gateway, scope: string) {
  return taskPanelResponseSchema.parse(await (await gateway.request(scope + '/tasks?view=panel')).json())
}

test('停止最后一个 Worker 后显示空态，重连后恢复断线时加入的例程', async ({ page, gateway }, info) => {
  let wire: WebSocketRoute | undefined
  let disconnected = false
  await page.routeWebSocket('**/ws?*', async (socket) => {
    if (disconnected) await socket.close({ code: 1001 })
    else {
      wire = socket
      socket.connectToServer()
    }
  })
  await openDot(page, gateway)
  await submit(page, '启动面板工作 ' + crypto.randomUUID())
  await gateway.waitForGate('panel-worker', 12_000)
  await submit(page, '面板 Router 等待 ' + crypto.randomUUID())
  await gateway.waitForGate('panel-router', 12_000)
  await expect(bar(page)).toHaveAccessibleName('后台进行中')
  await expect(bar(page).locator('[data-pixel="working"]')).toBeVisible()
  await bar(page).click()
  const worker = drawer(page).getByRole('region', { name: '面板 Worker', exact: true })
  await expect(worker).toBeVisible()
  await expect(taskRows(page)).toHaveCount(1)
  const stopped = page.waitForResponse((response) => response.request().method() === 'POST' && /\/api\/primary\/turns\/[^/]+\/cancel$/u.test(new URL(response.url()).pathname))
  await worker.getByRole('button', { name: '停止', exact: true }).click()
  expect((await stopped).status()).toBe(202)
  await expect(drawer(page).getByText('当前没有后台任务或子会话')).toBeVisible()
  await expect(page.locator('.task-bar')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('router-only-empty-panel.png') })

  disconnected = true
  await wire!.close({ code: 1001 })
  await expect(page.locator('[data-pixel="sync"]')).toBeVisible()
  const name = '断线时新例程 ' + crypto.randomUUID().slice(0, 6)
  await queueRoutine(gateway, name)
  await expect.poll(() => panel(gateway, 'primary')).toMatchObject({ total: 1, running: true, tasks: [{ source: 'routine', title: name }] })
  disconnected = false
  await gateway.waitForGate('panel-routine', 35_000)
  await expect(drawer(page).getByRole('region', { name, exact: true })).toBeVisible({ timeout: 12_000 })
  await expect(drawer(page).getByText('当前没有后台任务或子会话')).toHaveCount(0)
  await expect(page.locator('.task-bar [data-pixel="working"]')).toHaveCount(1)
  await page.screenshot({ path: info.outputPath('panel-after-reconnect.png') })
  await drawer(page).getByRole('button', { name: '关闭' }).click()
  await waitForConnected(page)
  await gateway.release('panel-router')
  await expect(page.getByText('Router 独立答复', { exact: true })).toBeVisible()
})

test('原始首批全是 Router 时仍能翻两页后台任务，子会话状态与任务隔离', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  await submit(page, '启动面板工作 ' + crypto.randomUUID())
  await gateway.waitForGate('panel-worker', 12_000)
  const firstRoutine = '面板例程 00'
  await queueRoutine(gateway, firstRoutine)
  await gateway.waitForGate('panel-routine', 35_000)
  const routerText = '面板 Router 等待 ' + crypto.randomUUID()
  const posted = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/primary/messages')
  await submit(page, routerText)
  const { message } = primaryMessageResponseSchema.parse(await (await posted).json())
  await gateway.waitForGate('panel-router', 12_000)
  const bubble = page.locator('[data-message-id="' + message.id + '"]')
  await bubble.locator('.thread-bubble').focus()
  await bubble.getByRole('button', { name: '转入子会话' }).click()
  const childPane = page.getByRole('region', { name: '子会话', exact: true })
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/task-threads')
  await submit(childPane, '独立子会话核对 ' + crypto.randomUUID())
  const { taskThread, turn } = await (await created).json()
  const child = taskThreadSchema.parse(taskThread)
  await expect(childPane.locator('.thread-anchor-status')).toHaveAttribute('data-status', 'queued')
  await childPane.getByRole('button', { name: '返回主对话' }).click()

  seedTaskPanelOverflow(gateway.database, { routines: 19, routerMessages: 0 })
  await page.reload()
  await waitForConnected(page)
  await expect(bar(page)).toHaveAccessibleName('后台进行中，22 项')

  await queueRoutine(gateway, '面板例程 20')
  await expect(bar(page)).toHaveAccessibleName('后台进行中，23 项')

  seedTaskPanelOverflow(gateway.database, { routines: 0, routerMessages: 20 })
  await page.reload()
  await waitForConnected(page)
  await expect(bar(page)).toHaveAccessibleName('后台进行中，23 项')
  const raw = await (await gateway.request('primary/tasks')).json()
  expect(raw.tasks).toHaveLength(20)
  expect(raw.tasks.map(({ source }: { source: string }) => source)).toEqual(Array(20).fill('router'))
  expect(await panel(gateway, 'task-threads/' + child.sessionId)).toMatchObject({ total: 1, running: false, tasks: [{ id: turn.id }] })

  await expect(bar(page).locator('[data-pixel="working"]')).toBeVisible()
  await bar(page).click()
  const next = drawer(page).getByRole('button', { name: '下一页' })
  const previous = drawer(page).getByRole('button', { name: '上一页' })
  const childCard = drawer(page).locator('[data-thread-id="' + child.sessionId + '"]')
  await expect(taskRows(page)).toHaveCount(20)
  await expect(childCard).toHaveAttribute('data-status', 'queued')
  await expect(previous).toBeDisabled()
  await expect(next).toBeEnabled()
  await expect(drawer(page).getByText('当前没有后台任务或子会话')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('panel-first-page.png') })
  await next.click()
  await expect(taskRows(page)).toHaveCount(2)
  await expect(previous).toBeEnabled()
  await expect(next).toBeDisabled()
  await expect(drawer(page).getByRole('region', { name: firstRoutine, exact: true })).toBeVisible()
  const worker = drawer(page).getByRole('region', { name: '面板 Worker', exact: true })
  await expect(worker).toBeVisible()
  await page.screenshot({ path: info.outputPath('panel-second-page.png') })
  await worker.getByRole('button', { name: '停止', exact: true }).click()
  await expect.poll(() => panel(gateway, 'task-threads/' + child.sessionId)).toMatchObject({ total: 1, running: true, tasks: [{ id: turn.id }] })
  await gateway.waitForGate('panel-child', 35_000)
  await expect(taskRows(page)).toHaveCount(1)
  await expect(childCard).toHaveAttribute('data-status', 'running')
  await expect(page.locator('.task-bar .task-count')).toHaveText('22')
  await childCard.getByRole('button', { name: /^查看/u }).click()
  await expect(childPane.locator('.thread-anchor-status')).toHaveAttribute('data-status', 'running')
  await expect(childPane.locator('form.dot-composer').getByRole('button', { name: '停止', exact: true })).toBeEnabled()
  await page.screenshot({ path: info.outputPath('scoped-child-task.png') })
})

import { expect } from '@playwright/test'
import type { Page, WebSocketRoute } from '@playwright/test'
import { cronJobSchema, primaryBootstrapSchema, routinePreviewResponseSchema, routinesResponseSchema } from '@hachimi/protocol'
import { assistantBubble } from './fixtures/broker-chat.ts'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'

test.use({ scenario: 'edge-cases', workerSlots: 2, reducedMotion: 'reduce' })

const thread = (page: Page) => page.getByRole('list', { name: '消息' })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
const state = async (gateway: Gateway) => primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
const socketPath = (socket: { url(): string }) => new URL(socket.url()).pathname === '/ws'

test('07：关闭最后一个客户端后照常触发，暂停错过下个槽位，恢复未来计划', async ({ page, context, gateway }, info) => {
  let closing = false
  let wire: WebSocketRoute | undefined
  await page.routeWebSocket('**/ws?*', async (socket) => {
    if (closing) await socket.close({ code: 1001 })
    else {
      wire = socket
      socket.connectToServer()
    }
  })
  const socket = page.waitForEvent('websocket', socketPath)
  await openDot(page, gateway)
  await navigate(page, '自动化')
  const automation = dialog(page, '自动化')
  const firstSlot = Math.floor(Date.now() / 1000) * 1000 + 8000
  const secondSlot = firstSlot + 8000
  const expression = [firstSlot, secondSlot].map((slot) => new Date(slot).getUTCSeconds()).join(',') + ' * * * * *'
  const plan = { expression, timeZone: 'UTC' }
  const previewed = await gateway.request('routines/preview', { method: 'POST', body: plan })
  const preview = routinePreviewResponseSchema.parse(await previewed.json())
  expect(preview.nextRuns.slice(0, 2)).toEqual([firstSlot, secondSlot])
  const createdRoutine = await gateway.request('routines', { method: 'POST', body: { ...plan, name: '无客户端巡检', prompt: '汇总定时巡检' } })
  expect(createdRoutine.status).toBe(201)
  const { session } = await state(gateway)
  const createdReminder = await gateway.request('reminders', { method: 'POST', body: { ...plan, sessionId: session.id, message: '无客户端提醒' } })
  expect(createdReminder.status).toBe(201)
  expect(cronJobSchema.parse(await createdReminder.json()).nextRunAtMs).toBe(firstSlot)
  const list = automation.getByRole('list', { name: '自动化列表' })
  await expect(list.getByRole('heading', { name: '无客户端巡检' })).toBeVisible()
  await expect(list.getByRole('heading', { name: '无客户端提醒' })).toBeVisible()
  closing = true
  await Promise.all([(await socket).waitForEvent('close', { timeout: 5000 }), wire!.close({ code: 1001 })])
  await page.close()
  expect(context.pages()).toHaveLength(0)
  expect(Date.now()).toBeLessThan(firstSlot)

  const routines = async () => routinesResponseSchema.parse(await (await gateway.request('routines')).json()).routines
  const reminders = async () => cronJobSchema.array().parse((await (await gateway.request('reminders')).json() as { reminders: unknown }).reminders)
  const history = async () => (await routines())[0]?.recentRuns
  const notices = async () => (await state(gateway)).tailMessages.filter(({ kind }) => kind === 'scheduled_reminder')
  await expect.poll(history, { timeout: 12_000 }).toEqual([
    expect.objectContaining({ status: 'completed', triggerKind: 'scheduled', scheduledAtMs: firstSlot }),
  ])
  expect(Date.now()).toBeGreaterThanOrEqual(firstSlot)
  expect(await notices()).toEqual([expect.objectContaining({ text: '无客户端提醒' })])

  const restored = await context.newPage()
  await restored.goto('/')
  await waitForConnected(restored)
  await expect(thread(restored).getByText('无客户端提醒', { exact: true })).toHaveCount(1)
  await expect(thread(restored).getByText('定时触发例程 · 无客户端巡检', { exact: true })).toHaveCount(1)
  await expect(assistantBubble(restored).getByText('定时巡检汇总已完成', { exact: true })).toHaveCount(1)
  await navigate(restored, '自动化')
  const settings = dialog(restored, '自动化')
  const targets = ['reminders/' + (await reminders())[0]!.id, 'routines/' + (await routines())[0]!.id]
  const setEnabled = async (enabled: boolean) => {
    for (const path of targets) expect((await gateway.request(path, { method: 'PATCH', body: { enabled } })).ok).toBe(true)
  }
  await setEnabled(false)
  await expect(settings.getByText('已暂停', { exact: true })).toHaveCount(2)
  await settings.getByText('最近运行', { exact: true }).click()
  const recorded = settings.getByRole('list', { name: '运行记录' }).getByRole('listitem')
  await expect(recorded).toHaveCount(1)
  const previewTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'medium' }).format(firstSlot)
  await expect(recorded).toContainText('定时 · ' + previewTime)
  await expect(recorded).toContainText('已完成')
  await expect.poll(async () => [...await reminders(), ...await routines()].map(({ nextRunAtMs }) => nextRunAtMs))
    .toEqual([null, null])
  await restored.screenshot({ path: info.outputPath('07-paused-after-offline-run.png') })
  expect(Date.now()).toBeLessThan(secondSlot)
  await expect.poll(async () => ({
    slotPassed: Date.now() >= secondSlot + 350,
    runs: (await history())?.length,
    reminders: (await notices()).length,
  }), { timeout: 10_000, intervals: [250] }).toEqual({ slotPassed: true, runs: 1, reminders: 1 })

  await setEnabled(true)
  await expect.poll(async () => [...await reminders(), ...await routines()].map(({ enabled, nextRunAtMs }) => ({
    enabled, scheduled: nextRunAtMs !== null && nextRunAtMs > Date.now(),
  }))).toEqual([{ enabled: true, scheduled: true }, { enabled: true, scheduled: true }])
})

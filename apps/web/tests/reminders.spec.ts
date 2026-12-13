import { expect } from '@playwright/test'
import { cronJobSchema, primaryBootstrapSchema, wsFrameV2Schema } from '@hachimi/protocol'
import type { WsFrameV2 } from '@hachimi/protocol'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test('自动化实时显示提醒变更，对话收到 WS 定时通知', async ({ page, gateway }, info) => {
  const frames: WsFrameV2[] = []
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/ws') return
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return
      const parsed = wsFrameV2Schema.safeParse(JSON.parse(payload))
      if (parsed.success) frames.push(parsed.data)
    })
  })
  await openDot(page, gateway)
  await navigate(page, '自动化')
  const dialog = page.getByRole('dialog', { name: '自动化' })
  await expect(dialog.getByText('还没有提醒或例程。')).toBeVisible()
  await page.screenshot({ path: info.outputPath('reminders-empty.png') })
  const text = '核对今天的研究报告'
  const { session } = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  const next = new Date(Date.now() + 4000)
  const created = await gateway.request('reminders', {
    method: 'POST', body: { sessionId: session.id, message: text, runAt: next.toISOString(), timeZone: 'UTC' },
  })
  expect(created.status).toBe(201)
  const job = cronJobSchema.parse(await created.json())
  const list = dialog.getByRole('list', { name: '自动化列表' })
  await expect(list.getByText(text, { exact: true })).toBeVisible()
  await expect(list.getByText('已启用', { exact: false })).toBeVisible()
  await page.screenshot({ path: info.outputPath('reminder-created.png') })
  await dialog.getByRole('button', { name: '关闭' }).click()

  const reminder = page.getByRole('region', { name: '定时提醒' })
  await expect(reminder.getByText(text, { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(reminder.locator('[data-pixel="reminder"]')).toBeVisible()
  const reminderMessage = page.getByRole('article').filter({ has: reminder })
  await expect(reminderMessage.getByRole('button', { name: '复制' })).toHaveCount(1)
  const pushed = frames.filter((frame) => frame.type === 'scheduled_reminder')
  expect(pushed).toMatchObject([{ message: { text, kind: 'scheduled_reminder' } }])
  await page.screenshot({ path: info.outputPath('reminder-received.png') })
  await page.reload()
  await waitForConnected(page)
  await expect(reminder).toHaveCount(1)
  await expect(reminder).toContainText(text)

  await navigate(page, '自动化')
  const resource = 'reminders/' + job.id
  await expect(list.getByText('已完成', { exact: true })).toBeVisible()
  await expect(list.getByText(/^at:/u)).toHaveCount(0)
  await expect(list.getByRole('button', { name: '恢复', exact: true })).toHaveCount(0)
  await expect(list.getByRole('button', { name: '试跑', exact: true })).toBeVisible()
  expect((await gateway.request(resource, { method: 'PATCH', body: { expression: '0 9 * * *', enabled: true } })).ok).toBe(true)
  await expect(list.getByText('已启用', { exact: true })).toBeVisible()
  expect((await gateway.request(resource, { method: 'PATCH', body: { enabled: false } })).ok).toBe(true)
  await expect(list.getByText('已暂停', { exact: true })).toBeVisible()
  await expect(list.getByRole('button', { name: '恢复', exact: true })).toBeVisible()
  expect((await gateway.request(resource, { method: 'DELETE' })).status).toBe(204)
  await expect(dialog.getByText('还没有提醒或例程。')).toBeVisible()

  // Paused one-shot reminder that passes its deadline without firing becomes "已过期" (not "已完成") and removes Resume
  const expiring = await gateway.request('reminders', {
    method: 'POST', body: { sessionId: session.id, message: '暂停后过期的单次提醒', runAt: new Date(Date.now() + 2500).toISOString(), timeZone: 'UTC' },
  })
  expect(expiring.status).toBe(201)
  const expiringJob = cronJobSchema.parse(await expiring.json())
  const expiringRow = list.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '暂停后过期的单次提醒', exact: true }) })
  await expect(expiringRow.getByText('已启用', { exact: true })).toBeVisible()
  expect((await gateway.request('reminders/' + expiringJob.id, { method: 'PATCH', body: { enabled: false } })).ok).toBe(true)
  await expect(expiringRow.getByText('已暂停', { exact: true })).toBeVisible()
  await expect.poll(async () => {
    const body = await (await gateway.request('reminders?v=2')).json() as { reminders: unknown }
    return cronJobSchema.array().parse(body.reminders).find(({ id }) => id === expiringJob.id)?.status
  }, { timeout: 10_000 }).toBe('expired')
  // Legacy GET /api/reminders omits v2 metadata keys so older strictObject clients stay compatible
  const legacyBody = await (await gateway.request('reminders')).json() as { reminders: Array<Record<string, unknown>> }
  const legacyExpiring = legacyBody.reminders.find((entry) => entry.id === expiringJob.id)
  expect(legacyExpiring).toBeDefined()
  expect('status' in legacyExpiring!).toBe(false)
  expect('scheduledAtMs' in legacyExpiring!).toBe(false)
  expect('canToggle' in legacyExpiring!).toBe(false)
  // Clicking stale Resume while dialog stayed open refreshes server status to 已过期, hides Resume, and clears stale retryable error
  await expiringRow.getByRole('button', { name: '恢复', exact: true }).click()
  await expect(expiringRow.getByText('已过期', { exact: true })).toBeVisible()
  await expect(expiringRow.getByRole('button', { name: '恢复', exact: true })).toHaveCount(0)
  await expect(expiringRow.getByRole('alert')).toHaveCount(0)
  expect((await gateway.request('reminders/' + expiringJob.id, { method: 'DELETE' })).status).toBe(204)
  await expect(dialog.getByText('还没有提醒或例程。')).toBeVisible()
})

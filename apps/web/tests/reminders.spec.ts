import { expect } from '@playwright/test'
import { wsFrameV2Schema } from '@hachimi/protocol'
import type { WsFrameV2 } from '@hachimi/protocol'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test('在自动化中创建提醒并立即在对话接收 WS 通知', async ({ page, gateway }, info) => {
  const frames: WsFrameV2[] = []
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/ws') return
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return
      const parsed = wsFrameV2Schema.safeParse(JSON.parse(payload))
      if (parsed.success) frames.push(parsed.data)
    })
  })
  await openDot(page, gateway.url)
  await navigate(page, '自动化')
  const dialog = page.getByRole('dialog', { name: '自动化' })
  await expect(dialog.getByText('还没有定时提醒')).toBeVisible()
  await page.screenshot({ path: info.outputPath('reminders-empty.png') })
  await dialog.getByRole('button', { name: '新建提醒' }).click()
  const text = '核对今天的研究报告'
  await dialog.getByLabel('提醒内容').fill(text)
  await dialog.getByLabel('时区').fill('UTC')
  const next = new Date(Date.now() + 7000)
  const expression = [next.getUTCSeconds(), next.getUTCMinutes(), next.getUTCHours(), '*', '*', '*'].join(' ')
  await dialog.getByLabel('Cron 表达式').fill(expression)
  const createResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/reminders' && response.request().method() === 'POST')
  await dialog.getByRole('button', { name: '创建提醒' }).click()
  expect((await createResponse).status()).toBe(201)
  const list = dialog.getByRole('list', { name: '提醒列表' })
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
  await list.getByRole('button', { name: '暂停', exact: true }).click()
  await expect(list.getByText('已暂停', { exact: false })).toBeVisible()
  await list.getByRole('button', { name: '启用', exact: true }).click()
  await expect(list.getByText('已启用', { exact: false })).toBeVisible()
  await list.getByRole('button', { name: '删除', exact: true }).click()
  await list.getByRole('button', { name: '确认删除' }).click()
  await expect(dialog.getByText('还没有定时提醒')).toBeVisible()
})

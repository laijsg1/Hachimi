import { expect } from '@playwright/test'
import { primaryBootstrapSchema, routinesResponseSchema } from '@hachimi/protocol'
import { sendChat } from './fixtures/broker-chat.ts'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.use({ scenario: 'automation-chat' })
test.describe.configure({ timeout: 60_000 })

test('对话确认后创建例程和巡检，并与提醒一起显示在只读列表', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  const { session } = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  const routines = async () => routinesResponseSchema.parse(await (await gateway.request('routines')).json()).routines
  const approval = page.getByRole('group', { name: '操作确认' })
  const dialog = page.getByRole('dialog', { name: '自动化' })
  const close = () => dialog.getByRole('button', { name: '关闭', exact: true }).click()
  const list = dialog.getByRole('list', { name: '自动化列表' })
  const row = (name: string) => list.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) })
  await navigate(page, '自动化')
  await expect(dialog).toContainText('在对话框中直接告诉 Hachimi，即可新建、修改或取消定时提醒、自动化例程与巡检。')
  await expect(dialog).toContainText('还没有提醒或例程。')
  await expect(row('Heartbeat 巡检')).toContainText('运维禁用')
  await expect(row('Heartbeat 巡检')).toContainText('没有启用的巡检任务')
  await expect(dialog.getByRole('tab')).toHaveCount(0)
  await expect(dialog.getByRole('form')).toHaveCount(0)
  await expect(dialog.getByRole('switch')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: /新建|立即试跑|编辑|删除/u })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('automation-empty.png') })
  await close()

  await sendChat(page, '每周核对公开报告')
  await expect.poll(routines).toMatchObject([{ name: '核对公开报告', enabled: true }])
  await expect(approval).toHaveCount(0)
  await sendChat(page, '巡检时核对公开公告')
  await expect(approval).toHaveCount(0)

  await navigate(page, '自动化')
  const reminder = '提交周报'
  expect((await gateway.request('reminders', { method: 'POST', body: {
    sessionId: session.id, message: reminder, expression: '0 9 * * 5', timeZone: 'UTC',
  } })).status).toBe(201)
  await expect(row(reminder)).toContainText('提醒')
  await expect(row(reminder)).toContainText('0 9 * * 5 · UTC')
  await expect(row('核对公开报告')).toContainText('例程')
  await expect(row('核对公开报告')).toContainText('已启用')
  await expect(row('核对公开报告')).toContainText('15 9 * * 1 · Asia/Shanghai')
  await expect(row('Heartbeat 巡检')).toContainText('每 30 分钟')
  await expect(row('Heartbeat 巡检').getByRole('list', { name: '巡检任务' })).toContainText('核对公开公告')
  const [routine] = await routines()
  expect((await gateway.request('routines/' + routine!.id, { method: 'PATCH', body: { enabled: false } })).ok).toBe(true)
  await expect(row('核对公开报告')).toContainText('已暂停')
  await page.screenshot({ path: info.outputPath('automation-unified.png') })
  await close()

  await gateway.restart()
  await waitForConnected(page)
  await navigate(page, '自动化')
  await expect(row('Heartbeat 巡检')).toContainText('核对公开公告')
  await close()
  await sendChat(page, '取消公开公告巡检')
  await expect(approval).toHaveCount(0)
  await navigate(page, '自动化')
  await expect(row('Heartbeat 巡检')).toContainText('没有启用的巡检任务')
})

test.describe('运维启用 Heartbeat', () => {
  test.use({ scenario: 'automation-workbench', heartbeat: { intervalMs: 150 } })

  test('统一列表实时显示运行、用户关闭和熔断', async ({ page, gateway }, info) => {
    await openDot(page, gateway)
    await navigate(page, '自动化')
    const list = page.getByRole('list', { name: '自动化列表' })
    const setEnabled = (userEnabled: boolean) => gateway.request('heartbeat', { method: 'PATCH', body: { userEnabled } })
    await expect(list.getByText('运行中', { exact: true })).toBeVisible()
    await expect(list).toContainText('今日调用')
    expect((await setEnabled(false)).ok).toBe(true)
    await expect(list.getByText('用户关闭', { exact: true })).toBeVisible()
    await gateway.setHeartbeatTasks('## Active Tasks\n- [核对公开公告](https://example.test/internal)')
    expect((await setEnabled(true)).ok).toBe(true)
    await gateway.waitForGate('heartbeat-circuit', 15_000)
    await gateway.release('heartbeat-circuit')
    await expect(list.getByText('熔断暂停', { exact: true })).toBeVisible()
    await expect(list).toContainText('执行器限流')
    await expect(list).toContainText('核对公开公告')
    await expect(list.getByRole('switch')).toHaveCount(1)
    await expect(list.getByRole('switch')).not.toBeChecked()
    await page.screenshot({ path: info.outputPath('heartbeat-circuit-broken.png') })
    expect((await setEnabled(true)).status).toBe(200)
    await expect(list.getByText('运行中', { exact: true })).toBeVisible()
    await expect(list.getByRole('switch')).toBeChecked()
  })
})

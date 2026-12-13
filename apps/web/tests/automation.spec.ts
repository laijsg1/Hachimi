import { expect } from '@playwright/test'
import { heartbeatStatusResponseSchema, primaryBootstrapSchema, routinesResponseSchema } from '@hachimi/protocol'
import { sendChat } from './fixtures/broker-chat.ts'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.use({ scenario: 'automation-chat' })
test.describe.configure({ timeout: 60_000 })

test('对话确认后创建例程并显示在自动化列表，巡检保持后台运行不展示卡片', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  const { session } = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  const routines = async () => routinesResponseSchema.parse(await (await gateway.request('routines')).json()).routines
  const heartbeat = async () => heartbeatStatusResponseSchema.parse(await (await gateway.request('heartbeat')).json())
  const approval = page.getByRole('group', { name: '操作确认' })
  const dialog = page.getByRole('dialog', { name: '自动化' })
  const close = () => dialog.getByRole('button', { name: '关闭', exact: true }).click()
  const list = dialog.getByRole('list', { name: '自动化列表' })
  const row = (name: string) => list.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) })
  await navigate(page, '自动化')
  await expect(dialog).toContainText('在对话框中直接告诉 Hachimi，即可新建、修改或取消定时提醒与自动化例程。')
  await expect(dialog).toContainText('还没有提醒或例程。')
  await expect(row('Heartbeat 巡检')).toHaveCount(0)
  await expect(dialog.getByRole('region', { name: '数据源感知' })).toHaveCount(0)
  await expect(dialog.getByRole('region', { name: /关注雷达|预期关注/u })).toHaveCount(0)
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
  await expect.poll(async () => (await heartbeat()).activeTasksSummary).toEqual(['核对公开公告'])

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
  await expect(row('Heartbeat 巡检')).toHaveCount(0)
  const [routine] = await routines()
  expect((await gateway.request('routines/' + routine!.id, { method: 'PATCH', body: { enabled: false } })).ok).toBe(true)
  await expect(row('核对公开报告')).toContainText('已暂停')
  await page.screenshot({ path: info.outputPath('automation-unified.png') })
  await close()

  await gateway.restart()
  await waitForConnected(page)
  await expect.poll(async () => (await heartbeat()).activeTasksSummary).toEqual(['核对公开公告'])
  await sendChat(page, '取消公开公告巡检')
  await expect(approval).toHaveCount(0)
  await expect.poll(async () => (await heartbeat()).activeTasksSummary).toEqual([])
})

test.describe('运维启用 Heartbeat', () => {
  test.use({ scenario: 'automation-workbench', heartbeat: { intervalMs: 150 } })

  test('Heartbeat 在后台正常运行与熔断，前端自动化页保持静默不展示卡片', async ({ page, gateway }) => {
    await openDot(page, gateway)
    const heartbeat = async () => heartbeatStatusResponseSchema.parse(await (await gateway.request('heartbeat')).json())
    const setEnabled = (userEnabled: boolean) => gateway.request('heartbeat', { method: 'PATCH', body: { userEnabled } })
    await navigate(page, '自动化')
    const dialog = page.getByRole('dialog', { name: '自动化' })
    const list = dialog.getByRole('list', { name: '自动化列表' })
    await expect(list.getByRole('heading', { name: 'Heartbeat 巡检' })).toHaveCount(0)
    await expect(list.getByRole('switch')).toHaveCount(0)
    await expect.poll(async () => (await heartbeat()).status).toBe('active')
    expect((await setEnabled(false)).ok).toBe(true)
    await expect.poll(async () => (await heartbeat()).status).toBe('off_by_user')
    await gateway.setHeartbeatTasks('## Active Tasks\n- [核对公开公告](https://example.test/internal)')
    expect((await setEnabled(true)).ok).toBe(true)
    await gateway.waitForGate('heartbeat-circuit', 15_000)
    await gateway.release('heartbeat-circuit')
    await expect.poll(async () => (await heartbeat()).status).toBe('circuit_broken')
    await expect(list.getByRole('heading', { name: 'Heartbeat 巡检' })).toHaveCount(0)
    expect((await setEnabled(true)).status).toBe(200)
    await expect.poll(async () => (await heartbeat()).status).toBe('active')
  })
})

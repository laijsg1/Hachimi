import { expect } from '@playwright/test'
import { routinePreviewResponseSchema, routineRunSchema } from '@hachimi/protocol'
import { navigate, openDot, test } from './fixtures/isolated-gateway.ts'

test.use({ scenario: 'automation-workbench' })
test.describe.configure({ timeout: 60_000 })

test('创建、编辑、试跑、暂停、恢复与删除例程，并显示运维禁用的巡检', async ({ page, gateway }, info) => {
  await openDot(page, gateway.url)
  await navigate(page, '自动化')
  const drawer = page.getByRole('dialog', { name: '自动化' })
  await drawer.getByRole('tab', { name: '自动化例程' }).click()
  const panel = drawer.getByRole('tabpanel', { name: '自动化例程' })
  await expect(panel.getByText('还没有自动化例程')).toBeVisible()
  await panel.getByRole('button', { name: '新建例程' }).click()
  const form = panel.getByRole('form', { name: '新建例程' })
  const name = '核对公开报告'
  const expression = '17 9 * * *'
  const timeZone = 'America/New_York'
  await form.getByLabel('例程名称').fill(name)
  await form.getByLabel('执行指令').fill('核对可公开访问的报告')
  const previewResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/routines/preview'
    && response.request().method() === 'POST'
    && response.request().postDataJSON().expression === expression
    && response.request().postDataJSON().timeZone === timeZone)
  await form.getByLabel('Cron 表达式').fill(expression)
  await form.getByLabel('IANA 时区').fill(timeZone)
  const serverPreview = await previewResponse
  expect(serverPreview.status()).toBe(200)
  const preview = routinePreviewResponseSchema.parse(await serverPreview.json())
  const previewRows = form.getByRole('region', { name: '未来 3 次预览' }).getByRole('listitem')
  await expect(previewRows).toHaveCount(3)
  for (const [index, formatted] of preview.formattedRuns.entries()) {
    await expect(previewRows.nth(index).locator('time')).toHaveAttribute('datetime', formatted)
    expect(Date.parse(formatted)).toBe(preview.nextRuns[index])
  }
  await page.screenshot({ path: info.outputPath('routine-preview.png') })
  await form.getByRole('button', { name: '创建例程' }).click()
  const card = panel.getByRole('list', { name: '例程列表' }).getByRole('listitem').filter({ has: page.getByRole('heading', { name }) })
  await expect(card.getByText('已启用')).toBeVisible()
  await expect(card.getByText('下次运行')).toBeVisible()
  await card.getByRole('button', { name: '编辑' }).click()
  const edit = panel.getByRole('form', { name: '编辑例程' })
  await expect(edit.getByLabel('例程名称')).toHaveValue(name)
  await edit.getByLabel('执行指令').fill('核对并简述公开报告')
  await edit.getByRole('button', { name: '保存例程' }).click()
  await expect(edit).toBeHidden()

  const runResponse = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/run-now'))
  await card.getByRole('button', { name: '立即试跑' }).click()
  const response = await runResponse
  expect(response.status()).toBe(200)
  const run = routineRunSchema.parse(await response.json())
  expect(run.idempotencyKey).toBe(response.request().postDataJSON().idempotencyKey)
  await gateway.waitForGate('routine-executing', 15_000)
  const history = card.getByRole('list', { name: '运行记录' })
  await expect(history.getByText('执行中')).toBeVisible()
  await page.screenshot({ path: info.outputPath('routine-running.png') })
  await drawer.getByRole('button', { name: '关闭' }).click()
  const capsule = page.getByRole('region', { name: '后台进行中' }).getByRole('region', { name })
  await expect(capsule).toHaveAttribute('data-task-id', run.turnId ?? '')
  await expect(capsule).toHaveAttribute('data-generation', '1')
  await expect(capsule.getByRole('button', { name: '停止' })).toBeEnabled()
  await expect(capsule.getByRole('button', { name: '插话' })).toBeEnabled()
  await page.screenshot({ path: info.outputPath('routine-capsule.png') })
  await navigate(page, '自动化')
  await drawer.getByRole('tab', { name: '自动化例程' }).click()
  await gateway.release('routine-executing')
  await expect(history.getByText('已完成')).toBeVisible()
  await page.screenshot({ path: info.outputPath('routine-completed.png') })
  await drawer.getByRole('button', { name: '关闭' }).click()
  await expect(page.getByText('手动试跑例程 · ' + name)).toBeVisible()
  await expect(page.getByText('例程试跑输出 · 已核对公开报告')).toBeVisible()
  await page.screenshot({ path: info.outputPath('routine-timeline.png') })

  await navigate(page, '自动化')
  await drawer.getByRole('tab', { name: '自动化例程' }).click()
  await card.getByRole('button', { name: '暂停', exact: true }).click()
  await expect(card.getByText('已暂停')).toBeVisible()
  await expect(card.getByText('—', { exact: true })).toBeVisible()
  await card.getByRole('button', { name: '恢复' }).click()
  await expect(card.getByText('已启用')).toBeVisible()
  await card.getByRole('button', { name: '删除', exact: true }).click()
  await card.getByRole('button', { name: '确认删除' }).click()
  await expect(panel.getByText('还没有自动化例程')).toBeVisible()

  await drawer.getByRole('tab', { name: 'Heartbeat 巡检' }).click()
  const heartbeat = drawer.getByRole('tabpanel', { name: 'Heartbeat 巡检' })
  await expect(heartbeat.getByText('运维禁用', { exact: true })).toBeVisible()
  await expect(heartbeat.getByRole('switch', { name: '启用巡检' })).toBeDisabled()
  await page.screenshot({ path: info.outputPath('heartbeat-ops-disabled.png') })
})

test.describe('运维启用 Heartbeat', () => {
  test.use({ heartbeat: { intervalMs: 150 } })

  test('显示运行、用户关闭和熔断，熔断后禁止从 UI 恢复', async ({ page, gateway }, info) => {
    await openDot(page, gateway.url)
    await navigate(page, '自动化')
    const drawer = page.getByRole('dialog', { name: '自动化' })
    await drawer.getByRole('tab', { name: 'Heartbeat 巡检' }).click()
    const panel = drawer.getByRole('tabpanel', { name: 'Heartbeat 巡检' })
    const toggle = panel.getByRole('switch', { name: '启用巡检' })
    await expect(panel.getByText('运行中', { exact: true })).toBeVisible()
    await expect(panel.getByText('今日调用')).toBeVisible()
    await expect(toggle).toBeChecked()
    await page.screenshot({ path: info.outputPath('heartbeat-active.png') })
    await toggle.click()
    await expect(panel.getByText('用户关闭', { exact: true })).toBeVisible()
    await expect(toggle).not.toBeChecked()
    await page.screenshot({ path: info.outputPath('heartbeat-user-disabled.png') })

    await gateway.setHeartbeatTasks('## Active Tasks\n- [核对公开公告](https://example.test/internal)')
    await toggle.click()
    await expect(panel.getByText('运行中', { exact: true })).toBeVisible()
    await expect(toggle).toBeChecked()
    await gateway.waitForGate('heartbeat-circuit', 15_000)
    await gateway.release('heartbeat-circuit')
    await expect(panel.getByText('熔断暂停', { exact: true })).toBeVisible()
    await expect(panel.getByText('执行器限流')).toBeVisible()
    await expect(panel.getByText('核对公开公告')).toBeVisible()
    await expect(panel.getByText('巡检已暂停。熔断必须由运维按恢复流程重置，前端开关无法解除。')).toBeVisible()
    await expect(toggle).toBeDisabled()
    await page.screenshot({ path: info.outputPath('heartbeat-circuit-broken.png') })
  })
})

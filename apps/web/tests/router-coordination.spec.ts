import { expect } from '@playwright/test'
import { primaryBootstrapSchema } from '@hachimi/protocol'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test.use({ routerEnabled: true, scenario: 'router-coordination' })

test('刷新后重建 Router 排队提示，最终直答替换流式预览', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  const composer = page.getByRole('textbox', { name: '任务' })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await composer.fill('第一条请求')
  await send.click()
  await gateway.waitForGate('router-first-held', 10_000)
  await composer.fill('第二条请求')
  await send.click()
  const waiting = page.getByText('已收到，正在处理…', { exact: true })
  await expect(waiting).toHaveCount(2)
  const queued = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  const second = queued.tailMessages.find(({ text }) => text === '第二条请求')!
  expect(queued.activeTasks).toContainEqual(expect.objectContaining({ id: second.turnId, executionStatus: 'queued' }))
  expect(queued.tailMessages.filter(({ turnId, role }) => turnId === second.turnId && role === 'assistant')).toEqual([])
  await page.reload()
  await waitForConnected(page)
  await expect(waiting).toHaveCount(2)
  await page.screenshot({ path: info.outputPath('router-after-reload.png') })
  await gateway.release('router-first-held')
  await gateway.waitForGate('router-second-preview', 10_000)
  const preview = page.getByRole('status', { name: '助手正在回复' })
  await expect(preview).toHaveText('预览已经送达')
  await expect(waiting).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('router-streaming-preview.png') })
  await gateway.release('router-second-preview')
  await expect(preview).toHaveCount(0)
  await expect(page.getByRole('list', { name: '消息' }).getByText('预览已经送达，这就是最终答复。', { exact: true })).toHaveCount(1)
  const done = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  expect(done.tailMessages.filter(({ turnId, role }) => turnId === second.turnId && role === 'assistant'))
    .toMatchObject([{ text: '预览已经送达，这就是最终答复。' }])
  await page.screenshot({ path: info.outputPath('router-final-reply.png') })
})

import { expect } from '@playwright/test'
import type { WebSocketRoute } from '@playwright/test'
import { primaryBootstrapSchema, primaryMessageResponseSchema } from '@hachimi/protocol'
import { routerBatchMemberIds } from '../../../tools/hachimi-ctl/tests/support/router-batch.ts'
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
  const waiting = page.getByRole('status', { name: 'Hachimi 正在回复' })
  const taskBar = page.getByRole('button', { name: /^后台进行中/u })
  await expect(waiting).toHaveCount(1)
  await expect(taskBar).toHaveCount(0)
  const queued = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  const second = queued.tailMessages.find(({ text }) => text === '第二条请求')!
  expect(queued.activeTasks).toContainEqual(expect.objectContaining({ id: second.turnId, executionStatus: 'queued' }))
  expect(queued.tailMessages.filter(({ turnId, role }) => turnId === second.turnId && role === 'assistant')).toEqual([])
  await page.reload()
  await waitForConnected(page)
  await expect(waiting).toHaveCount(1)
  await expect(taskBar).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('router-after-reload.png') })
  await gateway.release('router-first-held')
  await gateway.waitForGate('router-second-preview', 10_000)
  const preview = page.getByRole('status', { name: '助手正在回复' })
  await expect(preview).toHaveText('预览已经送达')
  await expect(waiting).toHaveCount(0)
  await expect(taskBar).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('router-streaming-preview.png') })
  await gateway.release('router-second-preview')
  await expect(preview).toHaveCount(0)
  await expect(page.getByRole('list', { name: '消息' }).getByText('预览已经送达，这就是最终答复。', { exact: true })).toHaveCount(1)
  const done = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  expect(done.tailMessages.filter(({ turnId, role }) => turnId === second.turnId && role === 'assistant'))
    .toMatchObject([{ text: '预览已经送达，这就是最终答复。' }])
  await page.screenshot({ path: info.outputPath('router-final-reply.png') })
})

test('超过 240 字的 Markdown 开场白在流式和正式气泡之间保持完整', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  await page.getByRole('textbox', { name: '任务' }).fill('请核对这段访谈的原始出处')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await gateway.waitForGate('interview-opening', 10_000)
  const live = page.getByRole('status', { name: '助手正在回复' })
  await expect(live.locator('strong')).toHaveText('David Senra')
  const opening = await live.innerText()
  expect(opening.length).toBeGreaterThan(240)
  await page.screenshot({ path: info.outputPath('opening-streamed.png') })
  await gateway.release('interview-opening')
  const messages = page.getByRole('list', { name: '消息' })
  const receipt = messages.locator('article[data-kind="receipt"][data-variant="assistant"]')
  await expect(receipt.locator('.thread-bubble')).toHaveText(opening)
  await expect(receipt.locator('strong')).toHaveText('David Senra')
  await expect(live).toHaveCount(0)
  await expect(messages.getByText('访谈原文已核对。', { exact: true })).toBeVisible({ timeout: 12_000 })
  await expect(messages).not.toContainText(/web_research|taskBucket|complexityScore|0\.8/u)
  await page.screenshot({ path: info.outputPath('opening-and-answer.png') })
})

test('窗口内三次发送，刷新和重连后仍然只有一轮和一条答复', async ({ browser, page, gateway }, info) => {
  let disconnected = false
  let wire: WebSocketRoute | undefined
  await page.routeWebSocket('**/ws?*', async (socket) => {
    if (disconnected) await socket.close({ code: 1001 })
    else {
      wire = socket
      socket.connectToServer()
    }
  })
  await openDot(page, gateway)
  const peerContext = await browser.newContext({
    baseURL: info.project.use.baseURL,
    viewport: info.project.name.includes('iPhone') ? { width: 1280, height: 800 } : { width: 390, height: 844 },
  })
  try {
    const peer = await peerContext.newPage()
    await openDot(peer, gateway)
    const peerMessages = peer.getByRole('list', { name: '消息' })
    const composer = page.getByRole('textbox', { name: '任务' })
    const send = page.getByRole('button', { name: '发送', exact: true })
    await composer.fill('第一条请求')
    await send.click()
    await gateway.waitForGate('router-first-held', 10_000)
    const inputs = ['合并本批的第一条', '第二条补充说明', '第三条保留来源']
    const admitted = []
    for (const text of inputs) {
      const response = await gateway.request('primary/messages', {
        method: 'POST',
        body: { localId: crypto.randomUUID(), text },
      })
      expect(response.status).toBe(200)
      admitted.push(primaryMessageResponseSchema.parse(await response.json()))
    }
    expect(admitted.map(({ turn }) => turn?.executionStatus)).toEqual(['queued', 'queued', 'queued'])
    expect(admitted[2]!.message.createdAtMs - admitted[0]!.message.createdAtMs).toBeLessThanOrEqual(1000)
    await gateway.release('router-first-held')
    await page.reload()
    await waitForConnected(page)
    await gateway.waitForGate('router-batch-held', 10_000)
    const waiting = page.getByRole('status', { name: 'Hachimi 正在回复' })
    const messages = page.getByRole('list', { name: '消息' })
    const taskBar = page.getByRole('button', { name: /^后台进行中/u })
    await expect(waiting).toHaveCount(1)
    await expect(taskBar).toHaveCount(0)
    for (const text of inputs) await expect(messages.getByText(text, { exact: true })).toHaveCount(1)
    const pending = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
    const user = pending.tailMessages.filter(({ role, text }) => role === 'user' && inputs.includes(text))
    expect(user.map(({ text }) => text)).toEqual(inputs)
    expect(user[2]!.createdAtMs - user[0]!.createdAtMs).toBeLessThanOrEqual(1000)
    expect(pending.activeTasks).toMatchObject([{ id: user[2]!.turnId, source: 'router', executionStatus: 'running' }])
    expect(routerBatchMemberIds(gateway.database, user[2]!.turnId!)).toEqual(user.map(({ id }) => id))
    await info.attach('batch-admitted-and-claimed', { body: JSON.stringify({ admitted, pending }, null, 2), contentType: 'application/json' })
    await page.screenshot({ path: info.outputPath('batch-three-origins-one-active.png') })

    disconnected = true
    await wire!.close({ code: 1001 })
    await expect(page.locator('[data-pixel="sync"]')).toBeVisible()
    await gateway.release('router-batch-held')
    await expect.poll(async () => primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
      .tailMessages.filter(({ role }) => role === 'assistant').length).toBe(2)
    const reply = '这三条合起来只有一条答复。'
    await expect(peerMessages.getByText(reply, { exact: true })).toHaveCount(1)
    for (const text of inputs) await expect(peerMessages.getByText(text, { exact: true })).toHaveCount(1)
    await peer.screenshot({ path: info.outputPath('batch-peer-live-final.png') })
    disconnected = false
    await waitForConnected(page)
    await expect(waiting).toHaveCount(0)
    await expect(messages.getByText(reply, { exact: true })).toHaveCount(1)
    await expect(page.getByRole('status', { name: '助手正在回复' })).toHaveCount(0)
    const done = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
    expect(done.activeTasks).toEqual([])
    expect(done.tailMessages.filter(({ role, text }) => role === 'assistant' && text === reply))
      .toMatchObject([{ turnId: user[2]!.turnId, text: reply }])
    await info.attach('batch-after-reconnect', { body: JSON.stringify(done, null, 2), contentType: 'application/json' })
    await page.screenshot({ path: info.outputPath('batch-reconnected-final.png') })

    await composer.fill('连发校验前置')
    await send.click()
    await gateway.waitForGate('router-ui-burst-held', 10_000)
    const uiInputs = ['界面连发第一条', '界面连发第二条', '界面连发第三条']
    for (const text of uiInputs) {
      const responsePromise = page.waitForResponse((value) => value.request().method() === 'POST' && new URL(value.url()).pathname === '/api/primary/messages')
      await composer.fill(text)
      await send.click()
      const response = await responsePromise
      expect(response.status()).toBe(200)
      expect(primaryMessageResponseSchema.parse(await response.json()).turn?.executionStatus).toBe('queued')
    }
    for (const text of uiInputs) await expect(messages.getByText(text, { exact: true })).toBeVisible()
    await gateway.release('router-ui-burst-held')
  } finally {
    await peerContext.close()
  }
})

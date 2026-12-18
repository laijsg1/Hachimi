import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import type { Locator, Page, WebSocketRoute } from '@playwright/test'
import {
  memoryStateSchema, messageV2Schema, primaryBootstrapSchema, primaryMessageRequestSchema,
  primaryMessageResponseSchema, primaryTasksResponseSchema,
} from '@hachimi/protocol'
import { assistantBubble, sendChat } from './fixtures/broker-chat.ts'
import { acceptConsent, navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'

test.use({ scenario: 'edge-cases', workerSlots: 2, reducedMotion: 'reduce' })
test.describe.configure({ mode: 'parallel' })

const thread = (page: Page) => page.getByRole('list', { name: '消息' })
const composer = (page: Page) => page.getByRole('textbox', { name: '任务' })
const task = (page: Page, name: string) => dialog(page, '任务与子会话').getByRole('region', { name, exact: true })
const openTasks = (page: Page) => page.getByRole('button', { name: /^后台进行中/u }).click()
const closeTasks = (page: Page) => dialog(page, '任务与子会话').getByRole('button', { name: '关闭' }).click()
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
const responseFor = (page: Page, path: string, method = 'GET') => page.waitForResponse((response) =>
  new URL(response.url()).pathname === '/api/' + path && response.request().method() === method)
const state = async (gateway: Gateway) => primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
const states = async (gateway: Gateway) => primaryTasksResponseSchema.parse(await (await gateway.request('primary/tasks?limit=100')).json()).tasks
const workerResults = async (gateway: Gateway) => (await state(gateway)).tailMessages.filter(({ kind }) => kind === 'worker_result')
const socketPath = (socket: { url(): string }) => new URL(socket.url()).pathname === '/ws'

async function pickFiles(page: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  const picker = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: '添加附件' }).click()
  await (await picker).setFiles(files)
}

async function download(page: Page, button: Locator, url: string, name: string, bytes: Buffer) {
  const received = page.waitForResponse(url)
  const saved = page.waitForEvent('download')
  await button.click()
  const response = await received
  expect(response.status()).toBe(200)
  expect(response.request().headers().authorization).toMatch(/^Bearer /u)
  const file = await saved
  expect(file.suggestedFilename()).toBe(name)
  expect(await readFile(await file.path())).toEqual(bytes)
}

test('01 / 02 / 06：双槽停止与插话隔离，排队任务冻结记忆版本', async ({ page, context, gateway }, info) => {
  test.slow()
  await openDot(page, gateway)

  await test.step('01 停止甲，乙与丙各完成一次', async () => {
    await sendChat(page, '任务甲')
    await gateway.waitForGate('edge-a')
    await sendChat(page, '任务乙')
    await gateway.waitForGate('edge-b')
    await sendChat(page, '任务丙')
    await openTasks(page)
    const a = task(page, '任务甲')
    const b = task(page, '任务乙')
    const cancelledId = await a.getAttribute('data-task-id')
    const siblingId = await b.getAttribute('data-task-id')
    await expect(a).toContainText('执行中')
    await expect(b).toContainText('执行中')
    await expect(task(page, '任务丙')).toContainText('排队')
    await page.screenshot({ path: info.outputPath('01-two-running-one-queued.png') })
    const stop = responseFor(page, 'primary/turns/' + cancelledId + '/cancel', 'POST')
    await a.getByRole('button', { name: '停止', exact: true }).click()
    expect((await stop).status()).toBe(202)
    await expect(a).toHaveCount(0)
    await expect(b).toContainText('执行中')
    await closeTasks(page)
    await gateway.release('edge-a')
    await gateway.release('edge-b')
    await expect(assistantBubble(page).getByRole('button', { name: '乙报告.md', exact: true })).toBeVisible()
    await expect(assistantBubble(page).getByText('丙执行成功', { exact: true })).toBeVisible()
    const results = await workerResults(gateway)
    expect(results).toHaveLength(2)
    expect(results.every(({ turnId }) => turnId !== cancelledId)).toBe(true)
    const report = results.find(({ turnId }) => turnId === siblingId)?.attachments[0]
    expect(report).toMatchObject({ name: '乙报告.md' })
    await download(page, assistantBubble(page).getByRole('button', { name: '乙报告.md', exact: true }),
      gateway.url + report!.url, report!.name, Buffer.from('乙的独立报告\n'))
    expect((await states(gateway)).find(({ id }) => id === cancelledId)?.executionStatus).toBe('cancelled')
    expect(await gateway.effects()).toBe('edge-c\n')
  })

  await test.step('02 插话保留附件，原执行无重复交付', async () => {
    await pickFiles(page, [{ name: '任务资料.txt', mimeType: 'text/plain', buffer: Buffer.from('原始代号 7391') }])
    await sendChat(page, '任务 M')
    await gateway.waitForGate('edge-m')
    await sendChat(page, '任务 S')
    await gateway.waitForGate('edge-s')
    await openTasks(page)
    const m = task(page, '任务 M')
    const s = task(page, '任务 S')
    const mId = await m.getAttribute('data-task-id')
    const sId = await s.getAttribute('data-task-id')
    const original = (await states(gateway)).find(({ id }) => id === mId)!
    await m.getByRole('button', { name: '插话', exact: true }).click()
    await m.getByRole('textbox', { name: '插话内容' }).fill('只交3条结论并保留7391')
    const steer = responseFor(page, 'primary/turns/' + mId + '/steer', 'POST')
    await m.getByRole('button', { name: '提交插话' }).click()
    expect((await steer).status()).toBe(202)
    await expect(s).toContainText('执行中')
    await closeTasks(page)
    await gateway.release('edge-m')
    await gateway.release('edge-s')
    await expect(assistantBubble(page).getByText('保留代号 7391', { exact: true })).toBeVisible()
    await expect(assistantBubble(page).getByText('S 独立完成', { exact: true })).toBeVisible()
    const family = (await states(gateway)).filter(({ userMessageId, source }) => userMessageId === original.userMessageId && source === 'worker')
    expect(family).toHaveLength(2)
    expect(family).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: mId, generation: 1, executionStatus: 'cancelled' }),
      expect.objectContaining({ parentTurnId: mId, generation: 2, executionStatus: 'completed' }),
    ]))
    const results = await workerResults(gateway)
    expect(results.filter(({ turnId }) => family.some(({ id }) => id === turnId))).toEqual([
      expect.objectContaining({ turnId: family.find(({ generation }) => generation === 2)?.id, text: expect.stringContaining('7391') }),
    ])
    expect(results.filter(({ turnId }) => turnId === sId).map(({ text }) => text)).toEqual(['S 独立完成'])
  })

  await test.step('06 双槽占用期间通过对话更新记忆，按入队版本读取正文', async () => {
    const revision = async (content: string) => {
      const current = memoryStateSchema.parse(await (await gateway.request('memory?format=items')).json())
      return current.items.find(({ factKey }) => factKey === 'reply')?.content === content ? current.revision : 0
    }
    await sendChat(page, '以后请只输出青禾')
    await expect.poll(async () => {
      await gateway.request('memory/consolidate', { method: 'POST' })
      return revision('只输出青禾')
    }).toBeGreaterThan(0)
    const oldRevision = await revision('只输出青禾')
    await sendChat(page, '以后回复只输出白露')
    await expect.poll(async () => (await states(gateway)).every(t => !['queued', 'running', 'cancelling'].includes(t.executionStatus))).toBe(true)
    const review = Promise.allSettled([
      gateway.request('memory/consolidate', { method: 'POST', timeoutMs: 30_000 }),
    ])
    await gateway.waitForGate('edge-memory-replace')
    await sendChat(page, '占槽一')
    await gateway.waitForGate('edge-slot-one')
    await sendChat(page, '占槽二')
    await gateway.waitForGate('edge-slot-two')
    await sendChat(page, '任务 Q')
    await openTasks(page)
    await expect(task(page, '任务 Q')).toContainText('排队')
    const qId = await task(page, '任务 Q').getAttribute('data-task-id')
    await closeTasks(page)

    const peer = await context.newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    await navigate(peer, '记忆')
    const memory = dialog(peer, '记忆')
    await expect(memory.getByText('只输出青禾', { exact: true })).toBeVisible()
    await gateway.release('edge-memory-replace')
    const [reviewResult] = await review
    if (reviewResult.status === 'rejected') throw reviewResult.reason
    expect(reviewResult.value.ok).toBe(true)
    await expect(memory.getByText('只输出白露', { exact: true })).toBeVisible()
    await expect(memory.getByText('只输出青禾', { exact: true })).toHaveCount(0)
    const newRevision = await revision('只输出白露')
    expect(newRevision).toBe(oldRevision + 1)
    await peer.screenshot({ path: info.outputPath('06-updated-memory-with-queued-worker.png') })

    await sendChat(page, '任务 N')
    await openTasks(page)
    await expect(task(page, '任务 N')).toContainText('排队')
    const nId = await task(page, '任务 N').getAttribute('data-task-id')
    await closeTasks(page)
    const queued = (await states(gateway)).filter(({ id }) => id === qId || id === nId)
    expect(queued).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: qId, executionStatus: 'queued', memoryRevision: oldRevision }),
      expect.objectContaining({ id: nId, executionStatus: 'queued', memoryRevision: newRevision }),
    ]))
    await Promise.all([gateway.release('edge-slot-one'), gateway.release('edge-slot-two')])
    for (const text of ['Q 读取青禾', 'N 读取白露']) {
      await expect(assistantBubble(page).getByText(text, { exact: true })).toBeVisible()
    }
    await peer.close()
  })
})

async function pair(page: Page, entry: Locator, code: string, name: string) {
  await entry.click()
  const settings = dialog(page, '通用')
  await settings.getByRole('textbox', { name: '设备名称' }).fill(name)
  await settings.getByRole('textbox', { name: '配对码', exact: true }).fill(code)
  await settings.getByRole('button', { name: '确认配对' }).click()
  await waitForConnected(page)
  await settings.getByRole('button', { name: '关闭', exact: true }).click()
}

function orderedTimeline(page: Page) {
  return thread(page).locator('[data-message-seq]').evaluateAll((rows) =>
    rows.map((row) => [Number(row.getAttribute('data-message-seq')), row.querySelector('.thread-bubble')?.textContent]))
}

test('03 / 08：离线幂等补拉，普通设备在线撤销与重新配对', async ({ page, context, browser, gateway }, info) => {
  await page.goto('/')
  await acceptConsent(page)
  const freshPair = (tab: Page) => tab.getByRole('button', { name: '配对连接', exact: true })
  const ownerCode = await gateway.createPairing({ label: '联调网关', role: 'owner' })
  await pair(page, freshPair(page), ownerCode.pairing, '主设备 A')

  await test.step('03 网关收到消息后丢失回包，两标签页恢复到同一有序时间线', async () => {
    const peer = await context.newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    let offline = false
    let wire: WebSocketRoute | undefined
    const posted: ReturnType<typeof primaryMessageResponseSchema.parse>[] = []
    const inputs: ReturnType<typeof primaryMessageRequestSchema.parse>[] = []
    await page.routeWebSocket('**/ws?*', async (socket) => {
      if (offline) await socket.close({ code: 1001 })
      else {
        wire = socket
        socket.connectToServer()
      }
    })
    await page.reload()
    await waitForConnected(page)
    await page.route(gateway.url + '/api/**', async (route) => {
      if (offline) return route.abort('internetdisconnected')
      const request = route.request()
      if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/primary/messages') return route.continue()
      inputs.push(primaryMessageRequestSchema.parse(request.postDataJSON()))
      if (inputs.length !== 1) return route.continue()
      const accepted = await route.fetch()
      expect(accepted.ok()).toBe(true)
      posted.push(primaryMessageResponseSchema.parse(await accepted.json()))
      offline = true
      await wire?.close({ code: 1001 })
      await route.abort('internetdisconnected')
    })
    await sendChat(page, '离线消息 #1')
    await expect(page.getByText('网关暂时无法完成请求', { exact: true })).toBeVisible()
    await expect(composer(page)).toHaveValue('离线消息 #1')
    expect((await state(gateway)).tailMessages).toContainEqual(posted[0]?.message)
    await sendChat(peer, '另一标签页消息 #2')
    await expect(assistantBubble(peer).getByText('消息 #2 已处理', { exact: true })).toBeVisible()
    await expect(thread(page).getByText('另一标签页消息 #2', { exact: true })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('03-send-failed-draft-retained.png') })
    const caughtUp = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return response.ok() && url.pathname === '/api/primary/messages' && url.searchParams.has('after_seq')
    })
    offline = false
    await waitForConnected(page)
    const received = await (await caughtUp).json() as { messages: unknown }
    expect(messageV2Schema.array().parse(received.messages)).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: '另一标签页消息 #2', role: 'user' }),
    ]))
    const retry = responseFor(page, 'primary/messages', 'POST')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const response = await retry
    expect(response.ok()).toBe(true)
    expect(primaryMessageResponseSchema.parse(await response.json()).message).toEqual(posted[0]?.message)
    expect(inputs).toEqual([inputs[0], inputs[0]])
    await expect(composer(page)).toHaveValue('')
    const persisted = (await state(gateway)).tailMessages
    const first = persisted.filter(({ role, text }) => role === 'user' && text === '离线消息 #1')
    expect(first).toEqual([posted[0]?.message])
    const workers = (await states(gateway)).filter(({ source, parentTurnId }) => source === 'worker' && parentTurnId === posted[0]?.turn?.id)
    expect(workers).toEqual([expect.objectContaining({ executionStatus: 'completed' })])
    expect(await gateway.effects()).toBe('edge-retry\n')
    const expected = await orderedTimeline(peer)
    expect(expected.map(([seq]) => seq)).toEqual(persisted.map(({ seq }) => seq))
    await expect.poll(() => orderedTimeline(page)).toEqual(expected)
    await peer.close()
  })

  await test.step('08 在线撤销只断开普通设备，换码后恢复完整历史', async () => {
    const device = await browser.newContext({
      baseURL: info.project.use.baseURL, viewport: page.viewportSize(), isMobile: info.project.use.isMobile,
      hasTouch: info.project.use.hasTouch, userAgent: info.project.use.userAgent,
    })
    try {
      const peer = await device.newPage()
      await peer.goto('/')
      await acceptConsent(peer)
      const code = await gateway.createPairing({ label: '联调网关', role: 'device' })
      const socket = peer.waitForEvent('websocket', socketPath)
      await pair(peer, freshPair(peer), code.pairing, '普通设备 B')
      const wire = await socket
      const incoming: string[] = []
      wire.on('framereceived', ({ payload }) => incoming.push(payload.toString()))
      await expect.poll(() => orderedTimeline(peer)).toEqual(await orderedTimeline(page))
      await navigate(page, '通用')
      const settings = dialog(page, '通用')
      const devices = settings.getByRole('region', { name: '已配对设备' })
      const revoke = devices.getByRole('button', { name: '撤销 普通设备 B' })
      await revoke.click()
      await Promise.all([wire.waitForEvent('close', { timeout: 5000 }), devices.getByRole('button', { name: '确认撤销' }).click()])
      await expect(revoke).toHaveCount(0)
      await settings.getByRole('button', { name: '关闭', exact: true }).click()
      await sendChat(page, '撤销后的新消息')
      await expect(assistantBubble(page).getByText('主设备继续工作', { exact: true })).toBeVisible()
      const notice = peer.getByText('设备授权已失效，请重新配对', { exact: true })
      await expect(notice).toBeVisible()
      await expect(thread(peer).getByText('撤销后的新消息')).toHaveCount(0)
      expect(incoming.join('')).not.toContain('撤销后的新消息')
      await peer.reload()
      await expect(notice).toBeVisible()
      await expect(thread(peer).getByText('撤销后的新消息')).toHaveCount(0)
      await peer.screenshot({ path: info.outputPath('08-revoked-after-reload.png') })
      const replacement = await gateway.createPairing({ label: '联调网关', role: 'device' })
      expect(replacement.pairing).not.toBe(code.pairing)
      await pair(peer, peer.locator('header').getByRole('button', { name: '重新配对', exact: true }), replacement.pairing, '普通设备 B')
      await expect(notice).toHaveCount(0)
      await expect.poll(() => orderedTimeline(peer)).toEqual(await orderedTimeline(page))
    } finally {
      await device.close()
    }
  })
})

test('04 / 05：三份纯附件鉴权下载，同名周报跨回合封存', async ({ page, gateway }, info) => {
  await openDot(page, gateway)

  await test.step('04 附件上限、空正文发送与重载下载', async () => {
    const files = [
      { name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/5E8AAAAASUVORK5CYII=', 'base64') },
      { name: '报价 北京.txt', mimeType: 'text/plain', buffer: Buffer.from('北京报价 8600 元') },
      { name: '补充说明.md', mimeType: 'text/markdown', buffer: Buffer.from('上门安装已包含') },
    ]
    await pickFiles(page, files)
    const drafts = page.getByRole('list', { name: '待发送附件' })
    await expect(drafts.getByRole('listitem')).toHaveCount(3)
    await pickFiles(page, [{ name: '第四份.txt', mimeType: 'text/plain', buffer: Buffer.from('超出上限') }])
    await expect(page.getByRole('alert')).toContainText('每条消息最多添加 3 个附件')
    await expect(drafts.getByRole('listitem')).toHaveCount(3)
    for (const { name } of files) await expect(drafts.getByRole('button', { name: '移除 ' + name })).toBeVisible()
    await expect(composer(page)).toHaveValue('')
    const sent = responseFor(page, 'primary/messages', 'POST')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const admission = await sent
    expect(admission.ok()).toBe(true)
    const { message, turn } = primaryMessageResponseSchema.parse(await admission.json())
    expect(admission.request().postDataJSON()).toEqual({
      localId: message.localId, attachmentIds: message.attachments.map(({ id }) => id),
    })
    await expect(assistantBubble(page)).toHaveText(['已读取 PNG、北京报价 8600 元和补充说明：上门安装已包含'])
    expect((await states(gateway)).filter(({ parentTurnId, source }) => source === 'worker' && parentTurnId === turn?.id))
      .toEqual([expect.objectContaining({ executionStatus: 'completed' })])
    const image = message.attachments.find(({ name }) => name === 'pixel.png')!
    const preview = responseFor(page, image.url.replace('/api/', ''))
    await page.reload()
    await waitForConnected(page)
    expect((await preview).request().headers().authorization).toMatch(/^Bearer /u)
    const thumbnail = thread(page).getByRole('img', { name: image.name })
    await expect(thumbnail).toHaveAttribute('src', /^blob:/u)
    await expect.poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
    await page.screenshot({ path: info.outputPath('04-attachments-after-reload.png') })
    for (const { name, buffer } of files) {
      const file = message.attachments.find((attachment) => attachment.name === name)!
      await download(page, thread(page).getByRole('button', { name: '下载 ' + name, exact: true }), gateway.url + file.url, name, buffer)
    }
  })

  await test.step('05 两次写入同名文件，旧消息始终下载周三版', async () => {
    const name = '周报.md'
    const wednesday = Buffer.from('# 周报\nORION-551 周三\n')
    const friday = Buffer.from('# 周报\nORION-551 周五\n')
    const links = assistantBubble(page).getByRole('button', { name, exact: true })
    const reports = async () => (await workerResults(gateway)).filter(({ attachments }) => attachments.some((file) => file.name === name))
    await sendChat(page, '写周三周报')
    await expect(links).toHaveCount(1)
    const [old] = await reports()
    expect(await readFile(join(gateway.workspace, 'reports', old!.turnId!, name))).toEqual(wednesday)
    const oldUrl = gateway.url + old!.attachments[0]!.url
    await download(page, links.first(), oldUrl, name, wednesday)
    await page.reload()
    await waitForConnected(page)
    await sendChat(page, '更新为周五周报，保留 ORION-551')
    await expect(links).toHaveCount(2)
    const [, latest] = await reports()
    expect(await readFile(join(gateway.workspace, 'reports', latest!.turnId!, name))).toEqual(friday)
    const latestUrl = gateway.url + latest!.attachments[0]!.url
    expect(latestUrl).not.toBe(oldUrl)
    await download(page, links.first(), oldUrl, name, wednesday)
    await download(page, links.last(), latestUrl, name, friday)
  })
})

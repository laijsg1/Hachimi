import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import type { Locator, Page, WebSocketRoute } from '@playwright/test'
import {
  cronJobSchema, memoryStateSchema, messageV2Schema, primaryBootstrapSchema, primaryMessageRequestSchema,
  primaryMessageResponseSchema, primaryTasksResponseSchema, routinePreviewResponseSchema, routinesResponseSchema,
} from '@hachimi/protocol'
import { assistantBubble, sendChat } from './fixtures/broker-chat.ts'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'

test.use({ scenario: 'edge-cases', workerSlots: 2, opsPort: 0, reducedMotion: 'reduce' })
test.describe.configure({ mode: 'parallel' })

const thread = (page: Page) => page.getByRole('list', { name: '消息' })
const composer = (page: Page) => page.getByRole('textbox', { name: '任务' })
const task = (page: Page, name: string) => page.getByRole('region', { name: '后台进行中' }).getByRole('region', { name, exact: true })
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

async function openUserMemory(page: Page) {
  await navigate(page, '记忆')
  const memory = dialog(page, '记忆')
  await memory.getByRole('button', { name: 'USER.md', exact: true }).click()
  return { memory, editor: memory.getByRole('textbox', { name: 'USER.md 内容' }), save: memory.getByRole('button', { name: '保存记忆' }) }
}

test('01 / 02 / 06：双槽停止与插话隔离，排队任务冻结记忆版本', async ({ page, context, gateway }, info) => {
  await openDot(page, gateway.url)

  await test.step('01 停止甲，乙与丙各完成一次', async () => {
    await sendChat(page, '任务甲')
    await gateway.waitForGate('edge-a')
    await sendChat(page, '任务乙')
    await gateway.waitForGate('edge-b')
    const a = task(page, '任务甲')
    const b = task(page, '任务乙')
    const cancelledId = await a.getAttribute('data-task-id')
    const siblingId = await b.getAttribute('data-task-id')
    await expect(a).toContainText('执行中')
    await expect(b).toContainText('执行中')
    await sendChat(page, '任务丙')
    await expect(task(page, '任务丙')).toContainText('排队')
    await page.screenshot({ path: info.outputPath('01-two-running-one-queued.png') })
    const stop = responseFor(page, 'primary/turns/' + cancelledId + '/cancel', 'POST')
    await a.getByRole('button', { name: '停止', exact: true }).click()
    expect((await stop).status()).toBe(202)
    await expect(a).toHaveCount(0)
    await expect(b).toContainText('执行中')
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

  await test.step('06 双标签页保留 409 草稿，按入队版本读取 USER.md', async () => {
    const a = await openUserMemory(page)
    const saveRule = async (rule: string) => {
      await a.editor.fill(rule)
      const saved = responseFor(page, 'memory/user', 'PATCH')
      await a.save.click()
      const response = await saved
      expect(response.status()).toBe(200)
      await expect(a.memory.getByRole('status')).toHaveText('已保存')
      await a.memory.getByRole('button', { name: '关闭', exact: true }).click()
      return memoryStateSchema.parse(await response.json()).revision
    }
    const oldRevision = await saveRule('只输出青禾')
    await sendChat(page, '占槽一')
    await gateway.waitForGate('edge-slot-one')
    await sendChat(page, '占槽二')
    await gateway.waitForGate('edge-slot-two')
    await sendChat(page, '任务 Q')
    await expect(task(page, '任务 Q')).toContainText('排队')
    const qId = await task(page, '任务 Q').getAttribute('data-task-id')

    const peer = await context.newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    const b = await openUserMemory(peer)
    await expect(b.editor).toHaveValue('只输出青禾')
    await b.editor.fill('标签页 B 的草稿')
    await openUserMemory(page)
    const newRevision = await saveRule('只输出白露')
    expect(newRevision).toBeGreaterThan(oldRevision)
    const conflict = responseFor(peer, 'memory/user', 'PATCH')
    await b.save.click()
    expect((await conflict).status()).toBe(409)
    await expect(b.memory.getByRole('alert')).toContainText('这个文件已在其他位置更新')
    await expect(b.editor).toHaveValue('标签页 B 的草稿')
    await peer.screenshot({ path: info.outputPath('06-stale-memory.png') })
    await b.memory.getByRole('button', { name: '重新加载' }).click()
    await expect(b.editor).toHaveValue('只输出白露')

    await sendChat(page, '任务 N')
    await expect(task(page, '任务 N')).toContainText('排队')
    const nId = await task(page, '任务 N').getAttribute('data-task-id')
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
      await Promise.all([wire.waitForEvent('close', { timeout: 5000 }), revoke.click()])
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
  await openDot(page, gateway.url)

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
  await openDot(page, gateway.url)
  await navigate(page, '自动化')
  const automation = dialog(page, '自动化')
  await automation.getByRole('tab', { name: '自动化例程' }).click()
  await automation.getByRole('button', { name: '新建例程' }).click()
  const routineForm = automation.getByRole('form', { name: '新建例程' })
  await routineForm.getByLabel('例程名称').fill('无客户端巡检')
  await routineForm.getByLabel('执行指令').fill('汇总定时巡检')
  await routineForm.getByLabel('IANA 时区').fill('UTC')
  const firstSlot = Math.floor(Date.now() / 1000) * 1000 + 8000
  const secondSlot = firstSlot + 8000
  const expression = [firstSlot, secondSlot].map((slot) => new Date(slot).getUTCSeconds()).join(',') + ' * * * * *'
  const previewed = page.waitForResponse((response) => response.ok() && new URL(response.url()).pathname === '/api/routines/preview'
    && response.request().postDataJSON().expression === expression)
  await routineForm.getByLabel('Cron 表达式').fill(expression)
  const preview = routinePreviewResponseSchema.parse(await (await previewed).json())
  expect(preview.nextRuns.slice(0, 2)).toEqual([firstSlot, secondSlot])
  const previewRow = routineForm.getByRole('region', { name: '未来 3 次预览' }).locator('time').first()
  await expect(previewRow).toHaveAttribute('datetime', new Date(firstSlot).toISOString())
  const previewTime = await previewRow.innerText()
  await routineForm.getByRole('button', { name: '创建例程' }).click()
  await expect(automation.getByRole('heading', { name: '无客户端巡检' })).toBeVisible()
  await automation.getByRole('tab', { name: '定时提醒' }).click()
  await automation.getByRole('button', { name: '新建提醒' }).click()
  const reminder = automation.getByRole('form', { name: '新建提醒' })
  await reminder.getByLabel('提醒内容').fill('无客户端提醒')
  await reminder.getByLabel('Cron 表达式').fill(expression)
  await reminder.getByLabel('时区', { exact: true }).fill('UTC')
  const created = responseFor(page, 'reminders', 'POST')
  await reminder.getByRole('button', { name: '创建提醒' }).click()
  expect(cronJobSchema.parse(await (await created).json()).nextRunAtMs).toBe(firstSlot)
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
  const pause = () => settings.getByRole('button', { name: '暂停', exact: true }).click()
  await pause()
  await settings.getByRole('tab', { name: '自动化例程' }).click()
  const recorded = settings.getByRole('list', { name: '运行记录' }).getByRole('listitem')
  await expect(recorded).toHaveCount(1)
  await expect(recorded).toContainText('定时 · ' + previewTime)
  await expect(recorded).toContainText('已完成')
  await pause()
  await expect.poll(async () => [...await reminders(), ...await routines()].map(({ nextRunAtMs }) => nextRunAtMs))
    .toEqual([null, null])
  await restored.screenshot({ path: info.outputPath('07-paused-after-offline-run.png') })
  expect(Date.now()).toBeLessThan(secondSlot)
  await expect.poll(async () => ({
    slotPassed: Date.now() >= secondSlot + 350,
    runs: (await history())?.length,
    reminders: (await notices()).length,
  }), { timeout: 10_000, intervals: [250] }).toEqual({ slotPassed: true, runs: 1, reminders: 1 })

  await settings.getByRole('button', { name: '恢复', exact: true }).click()
  await settings.getByRole('tab', { name: '定时提醒' }).click()
  await settings.getByRole('button', { name: '启用', exact: true }).click()
  await expect.poll(async () => [...await reminders(), ...await routines()].map(({ enabled, nextRunAtMs }) => ({
    enabled, scheduled: nextRunAtMs !== null && nextRunAtMs > Date.now(),
  }))).toEqual([{ enabled: true, scheduled: true }, { enabled: true, scheduled: true }])
})

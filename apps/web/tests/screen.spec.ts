import { join } from 'node:path'
import { desktopFocusRequestSchema, desktopTicketV2ResponseSchema, desktopViewsResponseSchema } from '@hachimi/protocol'
import { expect } from '@playwright/test'
import type { Page, Response } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

test.use({ desktopEnabled: true })

async function openCloudDesktop(page: Page, mobile: boolean) {
  if (!mobile) {
    await page.getByRole('button', { name: '云电脑', exact: true }).click()
    return
  }
  await page.getByRole('button', { name: /^Hachimi，设置与管理/u }).click()
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  await settings.getByRole('button', { name: '打开云电脑', exact: true }).click()
}

test('云电脑默认折叠和只读，可接管、处理冲突并立即交还', async ({ page, gateway }, info) => {
  const browserErrors: string[] = []
  page.on('console', (message) => { if (message.type() === 'error') browserErrors.push(message.text()) })
  await openDot(page, gateway)
  const mobile = Boolean(info.project.use.isMobile)
  const toggle = page.getByRole('button', { name: '云电脑', exact: true })
  if (mobile) await expect(toggle).toHaveCount(0)
  else await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  const pane = page.getByRole('dialog', { name: '云电脑' })
  await expect(pane).toHaveCount(0)

  const viewRequest = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/desktop/ticket')
  await openCloudDesktop(page, mobile)
  expect((await viewRequest).request().postDataJSON()).toMatchObject({ mode: 'view' })
  await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
  await expect(pane.locator('canvas')).toBeVisible()
  await expect(pane.getByText('正在连接云电脑…')).toHaveCount(0)
  await expect.poll(() => pane.locator('canvas').evaluate((canvas: HTMLCanvasElement) =>
    Array.from(canvas.getContext('2d')?.getImageData(0, 0, 1, 1).data ?? []),
  )).toEqual([132, 104, 82, 255])
  if (info.project.use.isMobile) {
    await expect(pane).not.toHaveAttribute('data-inline', 'true')
    await expect(pane).toHaveJSProperty('clientWidth', 390)
    await expect(pane).toHaveJSProperty('clientHeight', 844)
  } else {
    await expect(pane).toHaveAttribute('data-inline', 'true')
    const bounds = await pane.boundingBox()
    const thread = await page.getByRole('main').boundingBox()
    expect(bounds?.x).toBeCloseTo((thread?.x ?? 0) + (thread?.width ?? 0), 0)
    await expect(page.getByRole('textbox', { name: '任务' })).toBeEditable()
  }
  const canvas = pane.locator('canvas')
  const readonly = gateway.screen.connections.at(-1)!
  expect(readonly.updates).toBeGreaterThan(0)
  await canvas.click()
  await canvas.press('a')
  expect(readonly.inputs).toEqual([])
  await page.screenshot({ path: info.outputPath('live-screen.png') })

  const other = 'other-playwright-device'
  const ticket = { method: 'POST', body: { mode: 'takeover', deviceId: other } }
  expect((await gateway.request('desktop/ticket', ticket)).ok).toBe(true)
  const takeover = pane.getByRole('button', { name: '接管操作' })
  await takeover.click()
  await expect(pane.getByRole('alert')).toContainText('云电脑正由其他设备或任务控制')
  await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
  expect((await gateway.request('desktop/release', { method: 'POST', body: { deviceId: other } })).status).toBe(204)
  await takeover.click()
  await expect(takeover).toHaveAttribute('aria-pressed', 'true')
  await expect(canvas).toBeVisible()
  await expect.poll(() => gateway.screen.connections.at(-1)?.updates ?? 0).toBeGreaterThan(0)
  const control = gateway.screen.connections.at(-1)!
  expect(control).not.toBe(readonly)
  const fluidButton = pane.getByRole('button', { name: '流畅', exact: true })
  const sharpButton = pane.getByRole('button', { name: '清晰', exact: true })
  await expect(fluidButton).toHaveAttribute('aria-pressed', 'true')
  await sharpButton.click()
  await expect(sharpButton).toHaveAttribute('aria-pressed', 'true')
  await expect(fluidButton).toHaveAttribute('aria-pressed', 'false')
  expect(gateway.screen.connections.at(-1)).toBe(control)
  await fluidButton.click()
  await expect(fluidButton).toHaveAttribute('aria-pressed', 'true')
  await canvas.click()
  await canvas.press('a')
  await expect.poll(() => control.inputs).toEqual(expect.arrayContaining([
    { type: 'pointer', buttons: 1, x: expect.any(Number), y: expect.any(Number) },
    { type: 'pointer', buttons: 0, x: expect.any(Number), y: expect.any(Number) },
    { type: 'key', down: true, keysym: 97 },
    { type: 'key', down: false, keysym: 97 },
  ]))
  await expect.poll(() => readonly.closed).toBe(true)
  expect(readonly.inputs).toEqual([])
  expect(gateway.screen.connections.map(({ protocolError }) => protocolError)).toEqual(gateway.screen.connections.map(() => undefined))
  await info.attach('rfb-input', { body: JSON.stringify(gateway.screen.connections), contentType: 'application/json' })
  expect((await gateway.request('desktop/ticket', ticket)).status).toBe(409)
  await pane.getByRole('button', { name: '交还控制' }).click()
  await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
  expect((await gateway.request('desktop/ticket', ticket)).ok).toBe(true)
  await pane.getByRole('button', { name: '关闭' }).click()
  await expect(pane).toHaveCount(0)
  if (!mobile) await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(browserErrors.filter((message) => message.includes('disconnected RFB object'))).toEqual([])
})

test('云电脑在连接或接管请求进行中支持立即关闭，并自动释放迟到的接管租约', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  const mobile = Boolean(info.project.use.isMobile)
  const pane = page.getByRole('dialog', { name: '云电脑' })
  const headerToggle = page.getByRole('button', { name: '云电脑', exact: true })

  // 1. Delay initial view ticket: connecting status is visible, and Close (×) closes immediately without reopening.
  const viewGate = Promise.withResolvers<void>()
  await page.route('**/api/desktop/ticket', async (route) => {
    await viewGate.promise
    await route.continue()
  }, { times: 1 })
  await openCloudDesktop(page, mobile)
  await expect(pane).toBeVisible()
  await expect(pane.getByRole('status')).toContainText('正在连接云电脑…')
  if (!mobile) {
    await expect(headerToggle).toBeEnabled()
  }
  await pane.getByRole('button', { name: '关闭' }).click()
  await expect(pane).toHaveCount(0)
  viewGate.resolve()
  await expect(pane).toHaveCount(0)

  // 2. Desktop header toggle also closes immediately while a takeover ticket is in flight, and releases the late lease.
  await openCloudDesktop(page, mobile)
  await expect(pane.locator('canvas')).toBeVisible()
  const takeoverGate = Promise.withResolvers<void>()
  await page.route('**/api/desktop/ticket', async (route) => {
    await takeoverGate.promise
    await route.continue()
  }, { times: 1 })
  const lateTicket = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/desktop/ticket')
  const lateRelease = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/desktop/release')
  await pane.getByRole('button', { name: '接管操作' }).click()
  if (mobile) {
    await pane.getByRole('button', { name: '关闭' }).click()
  } else {
    await expect(headerToggle).toBeEnabled()
    await headerToggle.click()
  }
  await expect(pane).toHaveCount(0)
  takeoverGate.resolve()
  expect((await lateTicket).status()).toBe(200)
  expect((await lateRelease).status()).toBe(204)
  await expect(pane).toHaveCount(0)

  // Competing device can immediately acquire takeover (200, not 409) because the late lease was released!
  const other = 'competing-after-cancel-close'
  expect((await gateway.request('desktop/ticket', { method: 'POST', body: { mode: 'takeover', deviceId: other } })).status).toBe(200)
  expect((await gateway.request('desktop/release', { method: 'POST', body: { deviceId: other } })).status).toBe(204)
})

test('云电脑在 RFB 握手进行中交还控制不触发 noVNC 1006 控制台错误 (R3-B1)', async ({ page, gateway }, info) => {
  const mobile = Boolean(info.project.use.isMobile)
  const visualOut = process.env.HACHIMI_VISUAL_OUT
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  page.on('pageerror', (error) => pageErrors.push(error.message))

  let vncIndex = 0
  const takeoverWsHeld = Promise.withResolvers<void>()
  await page.routeWebSocket(/\/ws\/vnc/u, (ws) => {
    vncIndex += 1
    const server = ws.connectToServer()
    if (vncIndex === 2) {
      // Hold the takeover RFB handshake: server attaches socket, but RFB banner is withheld
      // so noVNC stays deterministically in _rfbConnectionState === 'connecting'.
      server.onMessage(() => {
        takeoverWsHeld.resolve()
      })
    }
  })

  await openDot(page, gateway)
  if (mobile) {
    await page.evaluate(() => {
      const raw = localStorage.getItem('hachimi.preferences')
      if (raw) {
        const prefs = JSON.parse(raw) as Record<string, unknown>
        prefs.theme = 'dark'
        localStorage.setItem('hachimi.preferences', JSON.stringify(prefs))
      }
    })
    await page.reload()
    await expect(page.getByRole('textbox', { name: '任务' })).toBeEditable()
  }

  await openCloudDesktop(page, mobile)
  const pane = page.getByRole('dialog', { name: '云电脑' })
  await expect(pane.locator('canvas')).toBeVisible()
  await expect(pane.getByText('正在连接云电脑…')).toHaveCount(0)

  // Start takeover and wait until the takeover VNC socket is open on server but RFB handshake is still held.
  await pane.getByRole('button', { name: '接管操作' }).click()
  await takeoverWsHeld.promise
  await expect(pane.getByText('正在连接云电脑…')).toBeVisible()

  // Immediately release during RFB handshake -> disconnectIfConnecting() prevents noVNC 1006 console.error!
  const releaseResponse = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/desktop/release')
  await pane.getByRole('button', { name: '交还控制' }).click()
  expect((await releaseResponse).status()).toBe(204)

  await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
  await expect(pane.locator('canvas')).toBeVisible()
  await expect(pane.getByText('正在连接云电脑…')).toHaveCount(0)

  const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflowX).toBe(0)
  const tag = mobile ? 'r3-cloud-desktop-mobile-dark' : 'r3-cloud-desktop-desktop-light'
  await page.screenshot({ path: visualOut ? join(visualOut, `${tag}.png`) : info.outputPath(`${tag}.png`) })

  // Competing device can immediately acquire takeover after release.
  const competing = 'competing-after-held-handshake-release'
  expect((await gateway.request('desktop/ticket', { method: 'POST', body: { mode: 'takeover', deviceId: competing } })).status).toBe(200)
  expect((await gateway.request('desktop/release', { method: 'POST', body: { deviceId: competing } })).status).toBe(204)

  await pane.getByRole('button', { name: '关闭' }).click()
  await expect(pane).toHaveCount(0)
  expect(consoleErrors).toEqual([])
  expect(pageErrors).toEqual([])
})

test.describe('Agent 浏览器操作', () => {
  test.use({ desktopBrowser: true, scenario: 'desktop-browser' })

  test('Agent 多窗口切换复用同一 VNC 连接，交还后继续操作', async ({ page, gateway }, info) => {
    test.slow()
    await openDot(page, gateway)
    await expect(page.getByRole('button', { name: '使用云电脑' })).toHaveCount(0)

    const send = page.getByRole('button', { name: '发送', exact: true })
    const input = page.getByRole('textbox', { name: '任务' })
    const approval = page.getByRole('group', { name: '操作确认' })
    expect(await (await gateway.request('primary/bootstrap')).json()).toMatchObject({ pendingPermissions: [] })
    const prompt = '浏览网页并提交表单 ' + crypto.randomUUID()
    await input.fill(prompt)
    const post = (response: Response) => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/primary/messages'
    await page.route('**/api/primary/messages', (route) => route.fulfill({
      status: 409, json: { error: '测试发送失败' },
    }), { times: 1 })
    await send.click()
    await expect(page.getByRole('alert')).toContainText('当前状态已更新，请查看后重试')
    await expect(input).toHaveValue(prompt)
    const [response] = await Promise.all([page.waitForResponse(post), send.click()])
    expect(response.status()).toBe(200)
    expect(response.request().postDataJSON()).toMatchObject({ text: prompt })
    expect(response.request().postDataJSON()).not.toHaveProperty('desktop')
    await gateway.waitForGate('desktop-browser-before-call')
    expect(gateway.browserMcp.calls()).toEqual([])
    const sockets: { markers: string[]; keys: number[] }[] = []
    page.on('websocket', socket => {
      if (new URL(socket.url()).pathname !== '/ws/vnc') return
      const markers: string[] = []
      const keys: number[] = []
      sockets.push({ markers, keys })
      socket.on('framesent', ({ payload }) => {
        if (typeof payload === 'string') markers.push(payload)
        else if (payload.length === 8 && payload[0] === 4) keys.push(payload.readUInt32BE(4))
      })
    })
    await openCloudDesktop(page, Boolean(info.project.use.isMobile))
    const pane = page.getByRole('dialog', { name: '云电脑' })
    const canvas = pane.locator('canvas')
    const pixel = () => canvas.evaluate((element: HTMLCanvasElement) =>
      [...element.getContext('2d')!.getImageData(0, 0, 1, 1).data])
    await expect(pane.getByText('只读查看：可实时观看 Agent 操作网页', { exact: true })).toBeVisible()
    await expect.poll(pixel).toEqual([132, 104, 82, 255])
    const windows = pane.getByRole('group', { name: '浏览器窗口' })
    const main = windows.getByRole('button', { name: '主浏览器' })
    await expect(main).toHaveAttribute('aria-pressed', 'true')
    await expect(windows.getByRole('button')).toHaveCount(1)
    await gateway.release('desktop-browser-before-call')
    await gateway.waitForGate('desktop-browser-continue')
    // The open pane learns of the new window via daemon SSE → gateway WS → GET views.
    await expect(windows.getByRole('button')).toHaveCount(2)
    const views = desktopViewsResponseSchema.parse(await (await gateway.request('desktop/views')).json())
    const worker = views.views.find(view => view.kind === 'worker')!
    const pill = windows.getByRole('button', { name: worker.label, exact: false })
    expect(gateway.browserMcp.calls()).toMatchObject([
      { name: 'browser_navigate', arguments: { url: 'http://example.test/form' } },
      { name: 'browser_snapshot' },
      { name: 'browser_type', arguments: { target: 'e2', text: '测试内容' } },
    ])
    await expect(approval).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('desktop-agent-before-click.png') })

    const takeover = pane.getByRole('button', { name: '接管操作' })
    const [viewFocused] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === '/api/desktop/view-focus'), pill.click(),
    ])
    expect(viewFocused.status()).toBe(200)
    expect(viewFocused.request().postDataJSON()).toMatchObject({
      scopeId: worker.scopeId, expectedOwnerId: worker.ownerId, expectedIncarnation: worker.incarnation,
    })
    await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
    await expect(takeover).toHaveAttribute('aria-pressed', 'false')
    await expect(pill).toHaveAttribute('aria-pressed', 'true')
    expect(sockets).toHaveLength(1)

    const [ticket] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === '/api/desktop/ticket'), takeover.click(),
    ])
    expect(ticket.request().postDataJSON()).toMatchObject({ protocol: 2, mode: 'takeover', scopeId: worker.scopeId,
      expectedOwnerId: worker.ownerId, expectedIncarnation: worker.incarnation })
    const { leaseId } = desktopTicketV2ResponseSchema.parse(await ticket.json())
    await expect(takeover).toHaveAttribute('aria-pressed', 'true')
    await expect(pill).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(pixel).toEqual([72, 113, 161, 255])
    const control = gateway.screen.connections.at(-1)!
    const originalCanvas = await canvas.elementHandle()
    if (!originalCanvas) throw new Error('Expected live canvas')
    expect(sockets).toHaveLength(2) // one read-only socket and one takeover socket
    await canvas.press('a')
    await expect.poll(() => control.inputs).toContainEqual({ type: 'key', down: true, keysym: 97 })
    if (info.project.use.isMobile) {
      await pane.getByRole('button', { name: '唤起键盘' }).click()
      await expect(pane.getByRole('textbox', { name: '云电脑键盘' })).toBeFocused()
    }

    const pending = Promise.withResolvers<void>()
    await page.route('**/api/desktop/focus', async route => {
      await pending.promise
      await route.continue()
    }, { times: 1 })
    const focusResponse = page.waitForResponse(res => new URL(res.url()).pathname === '/api/desktop/focus')
    await main.click()
    try {
      await expect(pane.getByText('正在切换画面…')).toBeVisible()
      await expect(pill).toBeDisabled()
      await expect.poll(() => sockets[1]?.markers).toEqual([JSON.stringify({ type: 'hachimi.cutover', cutoverSeq: 1 })])
      if (info.project.use.isMobile) {
        await expect(pane.getByRole('button', { name: '唤起键盘' })).toBeDisabled()
        await expect(pane.getByRole('textbox', { name: '云电脑键盘' })).not.toBeFocused()
      }
      await canvas.press('b')
    } finally { pending.resolve() }
    const focused = await focusResponse
    expect(focused.status()).toBe(200)
    expect(desktopFocusRequestSchema.parse(focused.request().postDataJSON())).toMatchObject({
      scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0, leaseId, cutoverSeq: 1,
    })
    await expect(main).toHaveAttribute('aria-pressed', 'true')
    await expect(main).toBeEnabled()
    await expect.poll(pixel).toEqual([132, 104, 82, 255])
    await canvas.press('c')
    await expect.poll(() => control.inputs).toContainEqual({ type: 'key', down: true, keysym: 99 })
    expect(control.inputs).not.toContainEqual({ type: 'key', down: true, keysym: 98 })
    expect(await canvas.evaluate((node, original) => node === original, originalCanvas)).toBe(true)
    expect(sockets).toHaveLength(2)
    // Simulate the selected Worker being replaced between the list and focus command.
    await page.route('**/api/desktop/focus', route => {
      const body = desktopFocusRequestSchema.parse(route.request().postDataJSON())
      return route.continue({ postData: JSON.stringify({ ...body, expectedIncarnation: worker.incarnation + 1 }) })
    }, { times: 1 })
    await pill.click()
    await expect(pane.getByRole('alert')).toContainText('已返回只读查看')
    await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(pixel).toEqual([132, 104, 82, 255])
    await canvas.press('d')
    const [reViewFocused] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === '/api/desktop/view-focus'), pill.click(),
    ])
    expect(reViewFocused.status()).toBe(200)
    await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
    const [nextTicket] = await Promise.all([
      page.waitForResponse(res => new URL(res.url()).pathname === '/api/desktop/ticket'), takeover.click(),
    ])
    const replacement = desktopTicketV2ResponseSchema.parse(await nextTicket.json())
    expect(replacement.leaseId).toBeGreaterThan(leaseId!)
    await expect(pill).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(pixel).toEqual([72, 113, 161, 255])
    await canvas.press('e')
    const newControl = gateway.screen.connections.at(-1)!
    await expect.poll(() => newControl.inputs).toContainEqual({ type: 'key', down: true, keysym: 101 })
    expect(control.inputs).not.toContainEqual({ type: 'key', down: true, keysym: 100 })
    expect(sockets[1]?.keys).toEqual(expect.arrayContaining([97, 99]))
    expect(sockets[1]?.keys).not.toContain(98)
    expect(sockets[1]?.keys).not.toContain(100)
    expect(sockets[2]?.keys).not.toContain(100)
    expect(sockets[3]?.keys).toContain(101)
    expect(sockets[1]?.markers).toEqual([1, 2].map(cutoverSeq => JSON.stringify({ type: 'hachimi.cutover', cutoverSeq })))
    await info.attach('vnc-cutover', { body: JSON.stringify({ sockets, inputs: control.inputs }), contentType: 'application/json' })
    expect(gateway.screen.connections).toHaveLength(4)
    const [released] = await Promise.all([page.waitForResponse(res => new URL(res.url()).pathname === '/api/desktop/release'),
      pane.getByRole('button', { name: '交还控制' }).click()])
    expect(released.request().postDataJSON()).toMatchObject({ leaseId: replacement.leaseId })
    await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
    await gateway.release('desktop-browser-continue')
    await expect.poll(pixel).toEqual([26, 174, 117, 255])
    await expect.poll(() => gateway.browserMcp.requests.at(-1)?.method).toBe('DELETE')
    expect(gateway.browserMcp.calls().at(-1)).toEqual({ name: 'browser_click', arguments: { target: 'e3' } })
    await expect(approval).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('desktop-agent-after-click.png') })

    await takeover.click()
    await expect(pane.getByText('你正在控制云电脑：完成后点击「交还控制」', { exact: true })).toBeVisible()
    await expect(takeover).toHaveAttribute('aria-pressed', 'true')
    await page.screenshot({ path: info.outputPath('desktop-human-takeover.png') })
    await pane.getByRole('button', { name: '交还控制' }).click()
    await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
    await expect(pill).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(pixel).toEqual([72, 113, 161, 255])
    await pane.getByRole('button', { name: '关闭' }).click()
    await expect(page.getByText('网页操作完成', { exact: false })).toBeVisible()
    await info.attach('browser-mcp-calls', { body: JSON.stringify(gateway.browserMcp.calls()), contentType: 'application/json' })
  })

  test('WebSocket 被子类包装时云电脑仍可连接、接管、同连接切窗并交还', async ({ page, gateway }, info) => {
    test.slow()
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    // Registering any routeWebSocket causes Playwright to wrap global window.WebSocket
    // in a WebSocketMock subclass whose send/close/getters sit on the grandparent prototype.
    await page.routeWebSocket(/\/__wrapped_ws_probe__$/u, (ws) => { ws.connectToServer() })
    await openDot(page, gateway)

    const wrappedLayout = await page.evaluate(() => {
      const immediateProto = Object.getPrototypeOf(window.WebSocket.prototype) as object | null
      return {
        ownHasSend: Object.prototype.hasOwnProperty.call(window.WebSocket.prototype, 'send'),
        parentHasSend: immediateProto ? Object.prototype.hasOwnProperty.call(immediateProto, 'send') : false,
      }
    })
    expect(wrappedLayout).toEqual({ ownHasSend: false, parentHasSend: true })

    const input = page.getByRole('textbox', { name: '任务' })
    await input.fill('浏览网页并提交表单 ' + crypto.randomUUID())
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await gateway.waitForGate('desktop-browser-before-call')
    await gateway.release('desktop-browser-before-call')
    await gateway.waitForGate('desktop-browser-continue')

    const sockets: { markers: string[]; keys: number[] }[] = []
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname !== '/ws/vnc') return
      const markers: string[] = []
      const keys: number[] = []
      sockets.push({ markers, keys })
      socket.on('framesent', ({ payload }) => {
        if (typeof payload === 'string') markers.push(payload)
        else if (payload.length === 8 && payload[0] === 4) keys.push(payload.readUInt32BE(4))
      })
    })

    await openCloudDesktop(page, Boolean(info.project.use.isMobile))
    const pane = page.getByRole('dialog', { name: '云电脑' })
    const canvas = pane.locator('canvas')
    const pixel = () => canvas.evaluate((element: HTMLCanvasElement) =>
      [...element.getContext('2d')!.getImageData(0, 0, 1, 1).data])
    await expect.poll(pixel).toEqual([132, 104, 82, 255])

    const windows = pane.getByRole('group', { name: '浏览器窗口' })
    const main = windows.getByRole('button', { name: '主浏览器' })
    await expect(windows.getByRole('button')).toHaveCount(2)
    const views = desktopViewsResponseSchema.parse(await (await gateway.request('desktop/views')).json())
    const worker = views.views.find((view) => view.kind === 'worker')!
    const pill = windows.getByRole('button', { name: worker.label, exact: false })

    await pill.click()
    const takeover = pane.getByRole('button', { name: '接管操作' })
    await takeover.click()
    await expect(takeover).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(pixel).toEqual([72, 113, 161, 255])

    // Competing device takeover must be rejected with 409 while held.
    expect((await gateway.request('desktop/ticket', {
      method: 'POST', body: { mode: 'takeover', deviceId: 'wrapped-ws-competing-device' },
    })).status).toBe(409)

    const control = gateway.screen.connections.at(-1)!
    const originalCanvas = await canvas.elementHandle()
    if (!originalCanvas) throw new Error('Expected live canvas')
    expect(sockets).toHaveLength(2)

    await canvas.press('a')
    await expect.poll(() => control.inputs).toContainEqual({ type: 'key', down: true, keysym: 97 })

    // Same-socket view switch sends FIFO hachimi.cutover marker and suppresses input during cutover.
    const pendingFocus = Promise.withResolvers<void>()
    await page.route('**/api/desktop/focus', async (route) => {
      await pendingFocus.promise
      await route.continue()
    }, { times: 1 })
    const focusResponse = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/desktop/focus')
    await main.click()
    try {
      await expect(pane.getByText('正在切换画面…')).toBeVisible()
      await expect.poll(() => sockets[1]?.markers).toEqual([JSON.stringify({ type: 'hachimi.cutover', cutoverSeq: 1 })])
      await canvas.press('b')
    } finally {
      pendingFocus.resolve()
    }
    expect((await focusResponse).status()).toBe(200)
    await expect.poll(pixel).toEqual([132, 104, 82, 255])

    await canvas.press('c')
    await expect.poll(() => control.inputs).toContainEqual({ type: 'key', down: true, keysym: 99 })
    expect(control.inputs).not.toContainEqual({ type: 'key', down: true, keysym: 98 })
    expect(await canvas.evaluate((node, original) => node === original, originalCanvas)).toBe(true)
    expect(sockets).toHaveLength(2)

    await pane.getByRole('button', { name: '交还控制' }).click()
    await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
    await gateway.release('desktop-browser-continue')
    await expect(page.getByText('网页操作完成', { exact: false })).toBeVisible()
    expect(pageErrors).toEqual([])
  })
})

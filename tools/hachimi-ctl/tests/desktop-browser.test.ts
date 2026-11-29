import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { expect, it } from 'vitest'
import { primaryMessageResponseSchema, wsTicketSchema } from '@hachimi/protocol'
import { fillVaultPage } from '../../../apps/server/src/services/vault-browser-page.ts'
import { startPlaywrightMcpFixture, submittedPixel } from './support/playwright-mcp.ts'
import { startRfbScreen } from './support/rfb-screen.ts'
import { auditVaultBrowser } from './support/vault-browser-scenario.ts'
import { workbenchFixture } from './support/workbench.ts'

const options = { timeout: 8000 }
const browserScenario = fileURLToPath(new URL('../fixtures/desktop-browser.json', import.meta.url))

it('enforces the desktop lease while the real broker drives an isolated RFB screen and a sibling runs without using the browser', async () => {
  const fixture = await workbenchFixture()
  const screen = await startRfbScreen()
  const mcp = await startPlaywrightMcpFixture({
    onCall({ name }) { if (name === 'browser_click') screen.paint(submittedPixel) },
  })
  let socket: WebSocket | undefined
  try {
    await fixture.start(undefined, {
      vncPort: screen.port, desktopMcpUrl: mcp.url, workerSlots: 2,
      localMode: true, localAgyHome: join(fixture.isolation.root, 'agy-home'), requireAgyProfile: true,
      fakeAgy: { scenarioPath: browserScenario, dumpPath: join(fixture.isolation.root, 'agy.json') },
    })
    expect(await (await fixture.api('v2/capabilities')).json()).toMatchObject({
      desktopEnabled: true, desktopAutomationEnabled: true, vaultStatus: 'unconfigured',
    })
    const ticket = (mode: 'view' | 'takeover') => fixture.api('desktop/ticket', 'POST', { mode, deviceId: 'operator' })
    const handback = () => fixture.api('desktop/release', 'POST', { deviceId: 'operator' })
    const { ticket: view } = wsTicketSchema.parse(await (await ticket('view')).json())
    const ws = new WebSocket(fixture.url().replace('http:', 'ws:') + '/ws/vnc?' + new URLSearchParams({ ticket: view }))
    socket = ws
    const frames: Buffer[] = []
    ws.on('message', (bytes) => { if (Buffer.isBuffer(bytes)) frames.push(bytes) })
    await once(ws, 'open')
    await expect.poll(() => frames[0]?.toString()).toBe('RFB 003.008\n')
    ws.send(frames[0]!)
    await expect.poll(() => frames[1]).toEqual(Buffer.from([1, 1]))
    ws.send(Buffer.from([1]))
    await expect.poll(() => frames[2]).toEqual(Buffer.alloc(4))
    ws.send(Buffer.from([1]))
    await expect.poll(() => frames.length).toBe(4)
    const refresh = Buffer.from([3, 0, 0, 0, 0, 0, 0, 32, 0, 18])
    ws.send(refresh)
    const pixel = () => [...frames.at(-1)?.subarray(16, 19) ?? []]
    await expect.poll(pixel).toEqual([132, 104, 82])

    expect((await ticket('takeover')).status).toBe(200)
    const manual = await fixture.send('manual', '测试手动接管时打开网站')
    await expect.poll(async () => (await fixture.workerFor(manual.turn.id)).executionStatus, options).toBe('completed')
    expect((await fixture.bootstrap()).tailMessages.map(({ text }) => text)).toContain('用户正在手动控制云电脑。请等待用户交还控制后再使用浏览器。')
    expect(mcp.calls()).toEqual([])
    expect((await handback()).status).toBe(204)
    const input = { localId: 'desktop', text: '浏览网页并提交表单' }
    const post = (body: object) => fixture.api('primary/messages', 'POST', body)
    const response = await post(input)
    expect(response.status).toBe(200)
    const desktop = primaryMessageResponseSchema.parse(await response.json())
    expect((await post(input)).status).toBe(200)
    expect((await post({ ...input, desktop: true })).status).toBe(409)
    await expect.poll(() => fixture.reached('desktop-browser-before-call'), options).toBe(true)
    expect((await fixture.workerFor(desktop.turn!.id)).executionStatus).toBe('running')
    expect(mcp.calls()).toEqual([])
    expect((await ticket('takeover')).status).toBe(200)
    expect((await handback()).status).toBe(204)
    await fixture.release('desktop-browser-before-call')
    await expect.poll(() => fixture.reached('desktop-browser-continue'), options).toBe(true)
    expect((await ticket('takeover')).status).toBe(409)
    expect((await fixture.bootstrap()).pendingPermissions).toEqual([])
    const sibling = await fixture.send('sibling', '普通请求')
    expect((await post({ localId: 'sibling', text: '普通请求', desktop: false })).status).toBe(200)
    expect((await post({ localId: 'sibling', text: '普通请求', desktop: true })).status).toBe(409)
    await expect.poll(async () => (await fixture.workerFor(sibling.turn.id)).executionStatus, options).toBe('completed')
    expect((await fixture.bootstrap()).tailMessages.map(({ text }) => text).join('')).toContain('普通任务完成')
    expect(mcp.calls().map(({ name }) => name)).toEqual(['browser_navigate', 'browser_snapshot', 'browser_type'])

    ws.send(Buffer.from([3, 1, ...refresh.subarray(2)]))
    await fixture.release('desktop-browser-continue')
    await expect.poll(pixel, options).toEqual(submittedPixel)
    await expect.poll(async () => (await fixture.workerFor(desktop.turn!.id)).executionStatus, options).toBe('completed')
    expect(mcp.calls()).toEqual([
      { name: 'browser_navigate', arguments: { url: 'http://example.test/form' } },
      { name: 'browser_snapshot', arguments: {} },
      { name: 'browser_type', arguments: { target: 'e2', text: '测试内容' } },
      { name: 'browser_click', arguments: { target: 'e3' } },
    ])
    expect(mcp.requests.filter(({ method }) => method === 'initialize')).toHaveLength(4)
    expect(mcp.requests.at(-1)?.method).toBe('DELETE')
    expect(screen.connections[0]?.inputs).toEqual([])
    expect((await fixture.bootstrap()).pendingPermissions).toEqual([])
    expect((await ticket('takeover')).status).toBe(200)
    expect((await handback()).status).toBe(204)

    const command = await fixture.send('command', '/desktop 运行命令')
    expect((await post({ localId: 'command', text: '/desktop 运行命令', desktop: true })).status).toBe(200)
    await expect.poll(async () => (await fixture.bootstrap()).pendingPermissions.length, options).toBe(1)
    const [approval] = (await fixture.bootstrap()).pendingPermissions
    expect(approval).toMatchObject({ action: '执行命令', toolCallId: 'shell' })
    expect((await fixture.api('permissions/' + approval!.id + '/resolve', 'POST',
      { outcome: 'selected', optionId: 'shell-deny' })).status).toBe(200)
    await expect.poll(async () => (await fixture.workerFor(command.turn.id)).executionStatus, options).toBe('completed')
  } finally {
    socket?.terminate()
    await fixture.close()
    await Promise.all([screen.close(), mcp.close()])
  }
}, 20000)

it('rejects both desktop request forms before admitting a task when automation is disabled', async () => {
  const fixture = await workbenchFixture()
  try {
    await fixture.start({ steps: [] })
    expect(await (await fixture.api('v2/capabilities')).json()).toMatchObject({ desktopAutomationEnabled: false })
    for (const body of [{ text: '浏览网页', desktop: true }, { text: '/desktop 浏览网页' }]) {
      const response = await fixture.api('primary/messages', 'POST', { localId: 'desktop', ...body })
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: '云电脑浏览器操作尚未启用' })
    }
    expect((await fixture.bootstrap()).tailMessages).toEqual([])
    expect(await fixture.tasks()).toEqual([])
  } finally {
    await fixture.close()
  }
})

it('fills Vault credentials on a real Chromium page with zero approvals and seven clean surfaces', auditVaultBrowser, 35_000)

it('fills modern SPA forms with <input name="action">, async redirect submit, and 6-box split OTP in real Chromium', async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }))
  try {
    const page = await browser.newPage()
    const origin = 'https://modern-login.example.test'
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname === '/login') {
        await route.fulfill({ contentType: 'text/html', body: `
          <form method="post" action="/submit">
            <input type="hidden" name="action" value="do_login">
            <input id="u" type="email" autocomplete="username">
            <input id="p" type="password" autocomplete="current-password">
            <button id="go" type="submit">Login</button>
          </form>
        ` })
      } else if (url.pathname === '/submit') {
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<script>location.replace("/otp")</script>' })
      } else if (url.pathname === '/otp') {
        await route.fulfill({ contentType: 'text/html', body: `
          <form action="#">
            <div class="otp-boxes">
              ${Array.from({ length: 6 }, (_, i) => `<input id="d${i}" type="text" maxlength="1">`).join('')}
            </div>
          </form>
        ` })
      } else {
        await route.abort()
      }
    })

    await page.goto(origin + '/login')
    const loginResult = await page.evaluate(
      '(() => (' + fillVaultPage.toString() + ')(' + JSON.stringify(origin) + ','
        + JSON.stringify({ username: 'user@example.test', password: 'pw-secret-value', submitSelector: '#go' }) + '))()',
    )
    expect(loginResult).toBe('HACHIMI_VAULT=filled')
    await page.waitForURL(origin + '/otp')

    const otpResult = await page.evaluate(
      '(() => (' + fillVaultPage.toString() + ')(' + JSON.stringify(origin) + ','
        + JSON.stringify({ code: '192837' }) + '))()',
    )
    expect(otpResult).toBe('HACHIMI_VAULT=filled')
    const digits = await Promise.all(Array.from({ length: 6 }, (_, i) => page.locator('#d' + i).inputValue()))
    expect(digits).toEqual(['1', '9', '2', '8', '3', '7'])
  } finally {
    await browser.close()
  }
}, 20_000)

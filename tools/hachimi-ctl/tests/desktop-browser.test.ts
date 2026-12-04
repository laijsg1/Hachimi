import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { expect, it } from 'vitest'
import { primaryMessageResponseSchema, vaultEntryCreateSchema, wsTicketSchema } from '@hachimi/protocol'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { generateTotp } from '../../../apps/server/src/security/totp.ts'
import { createVaultStore } from '../../../apps/server/src/security/vault-store.ts'
import { createDesktopControlClient } from '../../../apps/server/src/services/desktop-control-client.ts'
import { createDesktopMcpBridge } from '../../../apps/server/src/services/desktop-mcp-bridge.ts'
import { fillVaultBrowser, listVaultLogins, scrubDesktopReply } from '../../../apps/server/src/services/vault-browser-fill.ts'
import { fillVaultPage } from '../../../apps/server/src/services/vault-browser-page.ts'
import { vaultEntries } from '../../../apps/server/src/services/vault-entries.ts'
import { startPlaywrightMcpFixture, submittedPixel } from './support/playwright-mcp.ts'
import { startScopedDesktopDaemon, startVaultLoginTarget } from './support/scoped-desktop.ts'
import { startRfbScreen } from './support/rfb-screen.ts'
import { auditVaultBrowser } from './support/vault-browser-scenario.ts'
import { workbenchFixture } from './support/workbench.ts'

const options = { timeout: 8000 }
const browserScenario = fileURLToPath(new URL('../fixtures/desktop-browser.json', import.meta.url))

it('lets two Workers use scoped browsers concurrently, fences both during takeover and resumes them on handback', async () => {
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
    const sibling = await fixture.send('sibling', '第二个浏览器窗口')
    await expect.poll(() => fixture.reached('sibling-browser-ready'), options).toBe(true)
    const { views } = await (await fixture.api('desktop/views')).json()
    expect(views.filter((v: { kind: string }) => v.kind === 'worker')).toHaveLength(2)
    const callsBeforeTakeover = mcp.calls()
    expect(callsBeforeTakeover.map(call => call.name)).toEqual(['browser_navigate', 'browser_snapshot', 'browser_type', 'browser_navigate'])
    expect((await ticket('takeover')).status).toBe(200)
    await fixture.release('sibling-browser-ready')
    await expect.poll(() => fixture.reached('sibling-fenced'), options).toBe(true)
    expect(mcp.calls()).toEqual(callsBeforeTakeover)
    expect((await handback()).status).toBe(204)
    await fixture.release('sibling-fenced')
    await expect.poll(async () => (await fixture.workerFor(sibling.turn.id)).executionStatus, options).toBe('completed')

    ws.send(Buffer.from([3, 1, ...refresh.subarray(2)]))
    await fixture.release('desktop-browser-continue')
    await expect.poll(pixel, options).toEqual(submittedPixel)
    await expect.poll(async () => (await fixture.workerFor(desktop.turn!.id)).executionStatus, options).toBe('completed')
    expect(mcp.calls()).toEqual([
      { name: 'browser_navigate', arguments: { url: 'http://example.test/form' } },
      { name: 'browser_snapshot', arguments: {} },
      { name: 'browser_type', arguments: { target: 'e2', text: '测试内容' } },
      { name: 'browser_navigate', arguments: { url: 'http://example.test/sibling' } },
      { name: 'browser_snapshot', arguments: {} },
      { name: 'browser_click', arguments: { target: 'e3' } },
    ])
    const calls = mcp.requests.filter(request => request.method === 'tools/call')
    expect(calls[0]?.scopeId).toBeTruthy()
    expect(calls[3]?.scopeId).toBeTruthy()
    expect(calls[3]?.scopeId).not.toBe(calls[0]?.scopeId)
    expect(calls[4]?.scopeId).toBe(calls[3]?.scopeId)
    expect(calls[5]?.scopeId).toBe(calls[0]?.scopeId)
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

it('drives the scoped production daemon and transactional Vault end-to-end through 2-step login, name="action" clobbering, 302 redirect, and 6-box split OTP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-real-mcp-'))
  let target: Awaited<ReturnType<typeof startVaultLoginTarget>> | undefined
  let daemon: Awaited<ReturnType<typeof startScopedDesktopDaemon>> | undefined
  const controller = new AbortController()
  try {
    const login = target = await startVaultLoginTarget()
    daemon = await startScopedDesktopDaemon(root)
    using db = openDatabase(join(root, 'vault.sqlite'))
    const keyPath = join(root, 'vault.keys.json')
    await writeFile(keyPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(root, keyPath)
    const entries = vaultEntries(db, vault, () => undefined)
    const password = 'pw_' + randomBytes(16).toString('hex')
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    const seed = Array.from(randomBytes(32), (byte) => alphabet[byte % alphabet.length]).join('')
    const entry = entries.create(vaultEntryCreateSchema.parse({
      kind: 'login',
      label: 'Real MCP Login',
      siteOrigin: login.origin + '/login',
      username: 'operator@example.test',
      password,
      totpSeed: seed.match(/.{4}/gu)!.join(' '),
    }))

    const control = createDesktopControlClient(daemon.url)
    const scopeId = crypto.randomUUID()
    const scope = { scopeId, grantGen: 1 }
    await control.activateScope({ ...scope, ownerId: scopeId, label: 'login' })
    const bridge = createDesktopMcpBridge(daemon.url)
    const session = await bridge.openSession(controller.signal, scope)
    try {
      const listed = listVaultLogins(db, vault, {})
      expect(JSON.stringify(listed)).toContain(entry.id)
      expect(JSON.stringify(listed)).not.toContain(password)

      await session.callTool('browser_navigate', { url: login.origin + '/login' }, controller.signal)
      const step1 = await fillVaultBrowser(db, vault, session, 'browser_fill_vault_login', {
        credentialId: entry.id, usernameSelector: '#u', submitSelector: '#next',
      }, controller.signal, () => undefined, { ...scope, control })
      expect(JSON.parse(step1.content[0]!.text)).toMatchObject({ filled: true, step: 'username', origin: login.origin })
      await expect.poll(() => login.state.submittedUsername, { timeout: 5000 }).toBe('operator@example.test')

      await expect.poll(async () => {
        const res = await session.callTool('browser_evaluate', { function: '() => location.pathname' }, controller.signal)
        return JSON.stringify(res)
      }, { timeout: 5000 }).toContain('/password')

      const step2 = await fillVaultBrowser(db, vault, session, 'browser_fill_vault_login', {
        credentialId: entry.id, passwordSelector: '#p', submitSelector: '#go',
      }, controller.signal, () => undefined, { ...scope, control })
      expect(JSON.parse(step2.content[0]!.text)).toMatchObject({ filled: true, step: 'password', origin: login.origin })
      await expect.poll(() => login.state.submittedPassword, { timeout: 5000 }).toBe(password)

      await expect.poll(async () => {
        const res = await session.callTool('browser_evaluate', { function: '() => location.pathname' }, controller.signal)
        return JSON.stringify(res)
      }, { timeout: 5000 }).toContain('/otp')

      const started = Date.now()
      const step3 = await fillVaultBrowser(db, vault, session, 'browser_fill_vault_totp', {
        credentialId: entry.id,
      }, controller.signal, () => undefined, { ...scope, control })
      expect(JSON.parse(step3.content[0]!.text)).toMatchObject({ filled: true })

      await session.callTool('browser_evaluate', { function: "() => document.querySelector('#verify').click()" }, controller.signal)
      await expect.poll(() => login.state.submittedOtp, { timeout: 5000 }).toMatch(/^\d{6}$/u)
      expect([generateTotp(seed, started).code, generateTotp(seed).code]).toContain(login.state.submittedOtp)

      const scrubbed = scrubDesktopReply(vault, { text: 'leaked ' + password + ' ' + login.state.submittedOtp })
      expect(JSON.stringify(scrubbed)).not.toContain(password)
      expect(JSON.stringify(scrubbed)).not.toContain(login.state.submittedOtp)
    } finally {
      try { await session.close() }
      finally { await control.revokeScope({ ...scope, closeWindows: true }) }
    }
  } finally {
    controller.abort()
    try { await Promise.all([daemon?.close(), target?.close()]) }
    finally { await rm(root, { recursive: true, force: true }) }
  }
}, 40_000)

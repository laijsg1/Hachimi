import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import {
  desktopCapabilitiesSchema,
  desktopTicketV2ResponseSchema,
  desktopViewsResponseSchema,
  pairingCreateResponseSchema,
  pairingRedeemResponseSchema,
} from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { detectLocalBrowserExecutable } from '../../../apps/server/src/desktop-daemon/local-browser.ts'
import { launchWithPortRetry } from '../src/port-retry.ts'
import { workbenchFixture } from './support/workbench.ts'

const pollOptions = { timeout: 15_000 }

function hasChromiumBinary(): boolean {
  try {
    detectLocalBrowserExecutable()
    return true
  } catch {
    return false
  }
}

async function startTestSite(nonceA: string, nonceB: string) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    if (pathname === '/page-a') {
      res.end([
        '<!doctype html><html><head><title>Page A</title></head><body style="margin:0;background:rgb(26,174,117)">',
        '<input id="note" style="position:fixed;left:40px;top:40px;width:260px;height:40px" />',
        '<select id="choice" style="position:fixed;left:40px;top:110px;width:220px;height:40px">',
        '<option value="a">Alpha</option><option value="b">Beta</option>',
        '</select>',
        `<div id="nonce-a" style="position:fixed;left:40px;top:180px">page-a-${nonceA}</div>`,
        '</body></html>',
      ].join(''))
      return
    }
    if (pathname === '/page-b') {
      res.end([
        '<!doctype html><html><head><title>Page B</title></head><body style="margin:0;background:rgb(72,113,161)">',
        `<div id="nonce-b" style="position:fixed;left:40px;top:40px">page-b-${nonceB}</div>`,
        '</body></html>',
      ].join(''))
      return
    }
    res.end('<!doctype html><html><head><title>Default</title></head><body>ok</body></html>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试站点端口不可用')
  return {
    port: address.port,
    origin: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

type WsJsonMessage = Record<string, unknown>

function connectBrowserWs(url: string) {
  const ws = new WebSocket(url)
  const messages: WsJsonMessage[] = []
  ws.on('message', (raw) => {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'object' && parsed !== null) {
        messages.push(parsed as WsJsonMessage)
      }
    } catch {
      // Ignore non-JSON payloads.
    }
  })
  return { ws, messages }
}

async function waitForWsMessage(
  messages: WsJsonMessage[],
  predicate: (msg: WsJsonMessage) => boolean,
): Promise<WsJsonMessage> {
  let matched: WsJsonMessage | undefined
  await expect.poll(() => {
    matched = messages.find(predicate)
    return matched !== undefined
  }, { timeout: 15_000 }).toBe(true)
  return matched!
}

it('drives fake-agy + real UDS desktop-daemon + real Chrome Pipe through multi-worker scope takeover, view/takeover WS, and port/device revocation boundaries', async () => {
  if (!hasChromiumBinary()) return

  const nonceA = randomBytes(6).toString('hex')
  const nonceB = randomBytes(6).toString('hex')
  const chineseInput = `你好端到端_${nonceA}`
  const site = await startTestSite(nonceA, nonceB)
  const fixture = await workbenchFixture()
  const sockets: WebSocket[] = []

  try {
    const opsToken = 'e2e-ops-' + randomBytes(8).toString('hex')
    const { gwPort, opsPort } = await launchWithPortRetry(async ({ allocatePort, captureOutput }) => {
      const nextGwPort = await allocatePort()
      const nextOpsPort = await allocatePort()
      await fixture.start({
        steps: [],
        variants: [
          {
            startsWith: 'worker-a',
            channel: 'worker',
            steps: [
              {
                type: 'mcp_call',
                server: 'hachimi_desktop',
                name: 'browser_navigate',
                arguments: { url: `${site.origin}/page-a` },
                expectPrefix: `Page URL: ${site.origin}/page-a`,
              },
              { type: 'gate', name: 'worker-a-ready' },
              {
                type: 'mcp_call',
                server: 'hachimi_desktop',
                name: 'browser_snapshot',
                arguments: {},
                expect: '用户正在手动控制内置浏览器。请等待用户交还控制后再使用浏览器。',
              },
              { type: 'gate', name: 'worker-a-after-fenced' },
              {
                type: 'mcp_call',
                server: 'hachimi_desktop',
                name: 'browser_evaluate',
                arguments: {
                  function: '() => JSON.stringify({ note: document.getElementById("note").value, choice: document.getElementById("choice").value })',
                },
                expectPrefix: '### Result\n',
              },
            ],
          },
          {
            startsWith: 'worker-b',
            channel: 'worker',
            steps: [
              {
                type: 'mcp_call',
                server: 'hachimi_desktop',
                name: 'browser_navigate',
                arguments: { url: `${site.origin}/page-b` },
                expectPrefix: `Page URL: ${site.origin}/page-b`,
              },
              { type: 'gate', name: 'worker-b-ready' },
              {
                type: 'mcp_call',
                server: 'hachimi_desktop',
                name: 'browser_snapshot',
                arguments: {},
                expectPrefix: `Page URL: ${site.origin}/page-b`,
              },
              {
                type: 'mcp_call',
                server: 'hachimi_desktop',
                name: 'browser_evaluate',
                arguments: {
                  function: '() => document.getElementById("nonce-b").textContent',
                },
                expectPrefix: '### Result\n',
              },
            ],
          },
          {
            startsWith: 'probe-denied-port',
            channel: 'worker',
            steps: [
              {
                type: 'mcp_call',
                server: 'hachimi_desktop',
                name: 'browser_navigate',
                arguments: { url: `http://127.0.0.1:${nextGwPort}/health` },
                expectPrefix: 'forbidden_local_port',
              },
            ],
          },
        ],
      }, {
        port: nextGwPort,
        localMode: true,
        localDesktop: true,
        workerSlots: 2,
        localAgyHome: join(fixture.isolation.root, 'agy-home'),
        requireAgyProfile: true,
        ops: { port: nextOpsPort, token: opsToken, publicOrigin: `http://127.0.0.1:${nextGwPort}` },
        onOutput: captureOutput,
      })
      return { gwPort: nextGwPort, opsPort: nextOpsPort }
    }, {
      cleanupAttempt: async () => { await fixture.stop('SIGKILL') },
    })

    // 1. 能力协商与真懒启动
    const v2Caps = await (await fixture.api('v2/capabilities')).json() as Record<string, unknown>
    expect(v2Caps).toMatchObject({ desktopEnabled: true, desktopAutomationEnabled: true })

    const desktopCapsRes = await fixture.api('desktop/capabilities')
    expect(desktopCapsRes.status).toBe(200)
    expect(desktopCapabilitiesSchema.parse(await desktopCapsRes.json())).toEqual({
      transport: 'screencast',
      nativeWindowSupported: false,
      browserMode: 'headless',
    })

    const sockPath = join(fixture.isolation.root, 'desktop-daemon', 'daemon.sock')
    await expect(stat(sockPath)).rejects.toMatchObject({ code: 'ENOENT' })

    // 2. 双 Worker 并发 + Scope 级人工接管
    const [workerATurn, workerBTurn] = await Promise.all([
      fixture.send('worker-a', 'worker-a 打开 page-a'),
      fixture.send('worker-b', 'worker-b 打开 page-b'),
    ])
    await Promise.all([
      expect.poll(() => fixture.reached('worker-a-ready'), { timeout: 30_000 }).toBe(true),
      expect.poll(() => fixture.reached('worker-b-ready'), { timeout: 30_000 }).toBe(true),
    ])

    const sockStat = await stat(sockPath)
    expect(sockStat.mode & 0o777).toBe(0o600)

    let viewsPayload = desktopViewsResponseSchema.parse(await (await fixture.api('desktop/views')).json())
    await expect.poll(async () => {
      viewsPayload = desktopViewsResponseSchema.parse(await (await fixture.api('desktop/views')).json())
      const aliveWorkers = viewsPayload.views.filter((v) => v.kind === 'worker' && v.windowAlive)
      return aliveWorkers.length
    }, pollOptions).toBe(2)

    expect(viewsPayload.views.some((v) => v.kind === 'main')).toBe(true)
    const scopeA = viewsPayload.views.find((v) => v.kind === 'worker' && v.activeUrl.includes('/page-a'))
    const scopeB = viewsPayload.views.find((v) => v.kind === 'worker' && v.activeUrl.includes('/page-b'))
    expect(scopeA).toBeDefined()
    expect(scopeB).toBeDefined()

    const wsBase = fixture.url().replace(/^http:/u, 'ws:')

    // View connection watching Scope B (simulating iPhone)
    const viewTicketRes = await fixture.api('desktop/ticket', 'POST', {
      deviceId: 'iphone-view',
      mode: 'view',
      protocol: 2,
      scopeId: scopeB!.scopeId,
    })
    expect(viewTicketRes.status).toBe(200)
    const viewTicket = desktopTicketV2ResponseSchema.parse(await viewTicketRes.json())
    const viewConn = connectBrowserWs(`${wsBase}/ws/browser?ticket=${viewTicket.ticket}`)
    sockets.push(viewConn.ws)
    await once(viewConn.ws, 'open')
    const viewMeta = await waitForWsMessage(
      viewConn.messages,
      (m) => m.type === 'meta' && m.scopeId === scopeB!.scopeId && typeof m.url === 'string' && m.url.includes('/page-b'),
    )
    expect(viewMeta.scopeId).toBe(scopeB!.scopeId)
    await waitForWsMessage(
      viewConn.messages,
      (m) => m.type === 'frame' && m.scopeId === scopeB!.scopeId && typeof m.data === 'string' && m.data.length > 100,
    )

    // Takeover connection taking over Scope A
    const takeoverTicketRes = await fixture.api('desktop/ticket', 'POST', {
      deviceId: 'mac-takeover',
      mode: 'takeover',
      protocol: 2,
      scopeId: scopeA!.scopeId,
      expectedOwnerId: scopeA!.ownerId,
      expectedIncarnation: scopeA!.incarnation,
    })
    expect(takeoverTicketRes.status).toBe(200)
    const takeoverTicket = desktopTicketV2ResponseSchema.parse(await takeoverTicketRes.json())
    const takeoverConn = connectBrowserWs(`${wsBase}/ws/browser?ticket=${takeoverTicket.ticket}`)
    sockets.push(takeoverConn.ws)
    await once(takeoverConn.ws, 'open')
    await waitForWsMessage(
      takeoverConn.messages,
      (m) => m.type === 'meta' && m.scopeId === scopeA!.scopeId && typeof m.url === 'string' && m.url.includes('/page-a'),
    )
    await waitForWsMessage(
      takeoverConn.messages,
      (m) => m.type === 'frame' && m.scopeId === scopeA!.scopeId && typeof m.data === 'string' && m.data.length > 100,
    )

    // Wait until takeover lease is connected and input gate is open.
    await expect.poll(async () => {
      const views = desktopViewsResponseSchema.parse(await (await fixture.api('desktop/views')).json())
      return views.state
    }, pollOptions).toBe('connected')

    // View connection input must be rejected with view_mode_input_forbidden.
    viewConn.ws.send(JSON.stringify({ type: 'input', seq: 1, action: { kind: 'insert_text', text: 'forbidden' } }))
    expect(await waitForWsMessage(viewConn.messages, (m) => m.type === 'input_result' && m.seq === 1)).toEqual({
      type: 'input_result', seq: 1, ok: false, error: 'view_mode_input_forbidden',
    })

    // View connection switching to main does not disturb Scope A takeover lease.
    viewConn.ws.send(JSON.stringify({ type: 'subscribe', scopeId: 'main' }))
    await waitForWsMessage(viewConn.messages, (m) => m.type === 'meta' && m.scopeId === 'main')
    const viewsAfterViewSwitch = desktopViewsResponseSchema.parse(await (await fixture.api('desktop/views')).json())
    expect(viewsAfterViewSwitch.focusedScopeId).toBe(scopeA!.scopeId)
    expect(viewsAfterViewSwitch.leaseId).toBe(takeoverTicket.leaseId)
    expect(viewsAfterViewSwitch.state).toBe('connected')

    // During Scope A takeover:
    // - Worker A browser_snapshot is fenced and returns manual control notice;
    // - Worker B completes immediately without being blocked by Scope A takeover!
    await fixture.release('worker-a-ready')
    await expect.poll(() => fixture.reached('worker-a-after-fenced'), pollOptions).toBe(true)

    await fixture.release('worker-b-ready')
    await expect.poll(async () => (await fixture.workerFor(workerBTurn.turn.id)).executionStatus, pollOptions).toBe('completed')
    const bootAfterB = await fixture.bootstrap()
    expect(bootAfterB.tailMessages.some((m) => m.text.includes(`page-b-${nonceB}`))).toBe(true)

    // Human operates Scope A through /ws/browser: click #note -> insert_text -> select_inspect -> select_set
    takeoverConn.ws.send(JSON.stringify({
      type: 'input', seq: 10, action: { kind: 'mouse', type: 'mousePressed', x: 170, y: 60, button: 'left', clickCount: 1 },
    }))
    expect(await waitForWsMessage(takeoverConn.messages, (m) => m.type === 'input_result' && m.seq === 10)).toMatchObject({ ok: true })
    takeoverConn.ws.send(JSON.stringify({
      type: 'input', seq: 11, action: { kind: 'mouse', type: 'mouseReleased', x: 170, y: 60, button: 'left', clickCount: 1 },
    }))
    expect(await waitForWsMessage(takeoverConn.messages, (m) => m.type === 'input_result' && m.seq === 11)).toMatchObject({ ok: true })

    takeoverConn.ws.send(JSON.stringify({
      type: 'input', seq: 12, action: { kind: 'insert_text', text: chineseInput },
    }))
    expect(await waitForWsMessage(takeoverConn.messages, (m) => m.type === 'input_result' && m.seq === 12)).toMatchObject({ ok: true })

    takeoverConn.ws.send(JSON.stringify({
      type: 'input', seq: 13, action: { kind: 'select_inspect', x: 150, y: 130 },
    }))
    const inspectResult = await waitForWsMessage(takeoverConn.messages, (m) => m.type === 'input_result' && m.seq === 13)
    expect(inspectResult.ok).toBe(true)
    const inspectData = inspectResult.data as { options: Array<{ value: string }> }
    expect(inspectData.options.map((o) => o.value)).toEqual(['a', 'b'])

    takeoverConn.ws.send(JSON.stringify({
      type: 'input', seq: 14, action: { kind: 'select_set', x: 150, y: 130, values: ['b'] },
    }))
    expect(await waitForWsMessage(takeoverConn.messages, (m) => m.type === 'input_result' && m.seq === 14)).toMatchObject({
      ok: true, data: { updated: true },
    })

    // Release Scope A and let Worker A read #note and #choice.
    const releaseRes = await fixture.api('desktop/release', 'POST', {
      deviceId: 'mac-takeover',
      leaseId: takeoverTicket.leaseId,
    })
    expect(releaseRes.status).toBe(204)

    await fixture.release('worker-a-after-fenced')
    await expect.poll(async () => (await fixture.workerFor(workerATurn.turn.id)).executionStatus, pollOptions).toBe('completed')

    const bootAfterA = await fixture.bootstrap()
    expect(bootAfterA.pendingPermissions).toEqual([])
    const workerAReply = bootAfterA.tailMessages.map((m) => m.text).join('\n')
    expect(workerAReply).toContain(chineseInput)
    expect(workerAReply).toContain('\\"choice\\":\\"b\\"')

    // 3. 安全边界闭环: forbidden_local_port & paired device revocation closes /ws/browser
    const probeTurn = await fixture.send('probe-port', 'probe-denied-port 探测本地端口')
    await expect.poll(async () => (await fixture.workerFor(probeTurn.turn.id)).executionStatus, pollOptions).toBe('completed')
    const bootAfterProbe = await fixture.bootstrap()
    expect(bootAfterProbe.tailMessages.map((m) => m.text).join('\n')).toContain('forbidden_local_port')

    const createPairRes = await fetch(`http://127.0.0.1:${opsPort}/api/pairing/create`, {
      method: 'POST',
      headers: { authorization: `Bearer ${opsToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'iPhone Browser Test', role: 'device' }),
    })
    expect(createPairRes.status).toBe(201)
    const createdPair = pairingCreateResponseSchema.parse(await createPairRes.json())

    const redeemRes = await fetch(`${fixture.url()}/api/pairing/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: createdPair.code, deviceName: 'iPhone Browser Test' }),
    })
    expect(redeemRes.status).toBe(201)
    const pairedDevice = pairingRedeemResponseSchema.parse(await redeemRes.json())

    const deviceTicketRes = await fetch(`${fixture.url()}/api/desktop/ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${pairedDevice.bearerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: pairedDevice.deviceId, mode: 'view', protocol: 2, scopeId: 'main' }),
    })
    expect(deviceTicketRes.status).toBe(200)
    const deviceTicket = desktopTicketV2ResponseSchema.parse(await deviceTicketRes.json())

    const deviceWsConn = connectBrowserWs(`${wsBase}/ws/browser?ticket=${deviceTicket.ticket}`)
    sockets.push(deviceWsConn.ws)
    await once(deviceWsConn.ws, 'open')
    await waitForWsMessage(deviceWsConn.messages, (m) => m.type === 'meta')

    const wsClosed = once(deviceWsConn.ws, 'close')
    const revokeRes = await fixture.api(`devices/${pairedDevice.deviceId}`, 'DELETE')
    expect(revokeRes.status).toBe(204)
    await wsClosed
  } finally {
    for (const sock of sockets) sock.terminate()
    await fixture.close()
    await site.close()
  }
}, 60_000)

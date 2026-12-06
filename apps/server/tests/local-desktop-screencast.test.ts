import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { desktopCapabilitiesSchema, desktopTicketV2ResponseSchema } from '@hachimi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { openDatabase } from '../src/db/database.ts'
import { DesktopFileHandoff } from '../src/desktop-daemon/file-handoff.ts'
import { createDesktopDaemonServer } from '../src/desktop-daemon/http-server.ts'
import type { LocalBrowserManager } from '../src/desktop-daemon/local-browser.ts'
import { evictIdleWorkerScopesHelper } from '../src/desktop-daemon/scope-helpers.ts'
import { DesktopDaemonError } from '../src/desktop-daemon/scope-types.ts'
import { DesktopScopeController } from '../src/desktop-daemon/scope-controller.ts'
import { DesktopScreencastHub } from '../src/desktop-daemon/screencast.ts'
import { DesktopVaultTransactionManager } from '../src/desktop-daemon/vault-tx.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { attachWebSocket } from '../src/http/websocket.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAuth } from '../src/services/auth.ts'
import { createDesktopControlClient, DesktopControlHttpError } from '../src/services/desktop-control-client.ts'
import { createDesktopLease, desktopTarget } from '../src/services/desktop-lease.ts'
import type { Gateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createPairingService } from '../src/services/pairing.ts'
import { fillVaultBrowser } from '../src/services/vault-browser-fill.ts'
import { vaultEntries } from '../src/services/vault-entries.ts'

function createMockLocalBrowserEnv() {
  let instanceCounter = 0
  let targetCounter = 0
  const pagesByTargetId = new Map<string, {
    targetId: string
    windowId: number
    cdp: EventEmitter & { send: ReturnType<typeof vi.fn<(method: string, params?: Record<string, unknown>) => Promise<unknown>>>; detach: ReturnType<typeof vi.fn> }
    page: EventEmitter & {
      isClosed: () => boolean
      url: () => string
      title: () => Promise<string>
      goto: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      route: ReturnType<typeof vi.fn>
      evaluateHandle: ReturnType<typeof vi.fn>
    }
    url: string
    title: string
    closed: boolean
    selectionText: string
    selectValue: string
  }>()

  const createMockPage = (opts: { targetId?: string; windowId?: number; url?: string; title?: string } = {}) => {
    const targetId = opts.targetId ?? `target-${++targetCounter}`
    const windowId = opts.windowId ?? (100 + targetCounter)
    let pageUrl = opts.url ?? 'https://example.com/'
    let pageTitle = opts.title ?? `Page ${targetId}`
    let closed = false
    const record = {
      targetId,
      windowId,
      url: pageUrl,
      title: pageTitle,
      closed,
      selectionText: 'selected-text',
      selectValue: 'a',
      cdp: Object.assign(new EventEmitter(), {
        send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId } }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: `frame-${targetId}`, loaderId: 'loader-1', url: pageUrl } } }
          if (method === 'Browser.getWindowForTarget') return { windowId }
          if (method === 'Page.getNavigationHistory') {
            return { currentIndex: 1, entries: [{ id: 1, url: 'https://prev.example/' }, { id: 2, url: pageUrl }] }
          }
          if (method === 'Page.captureScreenshot') return { data: Buffer.from(`snap-${targetId}`).toString('base64') }
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 }
          if (method === 'Page.navigate' && typeof params?.url === 'string') {
            pageUrl = params.url
            record.url = params.url
            return { frameId: `frame-${targetId}`, loaderId: 'loader-2' }
          }
          if (method === 'Runtime.evaluate' && typeof params?.expression === 'string') {
            const expr = params.expression
            if (expr.includes('getSelection')) return { result: { value: record.selectionText } }
            if (expr.includes('HTMLSelectElement') && expr.includes('wanted')) {
              record.selectValue = 'b'
              return { result: { value: { updated: true } } }
            }
            if (expr.includes('HTMLSelectElement') && expr.includes('options')) {
              return {
                result: {
                  value: {
                    found: true,
                    multiple: false,
                    options: [
                      { value: 'a', label: 'Alpha', selected: record.selectValue === 'a', disabled: false },
                      { value: 'b', label: 'Beta', selected: record.selectValue === 'b', disabled: false },
                    ],
                  },
                },
              }
            }
          }
          return {}
        }),
        detach: vi.fn(async () => undefined),
      }),
      page: Object.assign(new EventEmitter(), {
        isClosed: () => closed,
        url: () => pageUrl,
        title: async () => pageTitle,
        goto: vi.fn(async (nextUrl: string) => {
          pageUrl = nextUrl
          record.url = nextUrl
          return null
        }),
        close: vi.fn(async () => {
          closed = true
          record.closed = true
          record.page.emit('close')
        }),
        route: vi.fn(async () => undefined),
        evaluateHandle: vi.fn(async () => ({
          evaluate: vi.fn(async (fn: unknown) => {
            const src = String(fn)
            if (src.includes('expectedBaseUri')) {
              return { status: 'filled', submitted: false }
            }
            return { url: pageUrl, origin: new URL(pageUrl).origin, protocol: new URL(pageUrl).protocol, baseURI: pageUrl }
          }),
          dispose: vi.fn(async () => undefined),
        })),
      }),
    }
    pagesByTargetId.set(targetId, record)
    return record
  }

  let pages: Array<ReturnType<typeof createMockPage>> = []
  let activeContext: (EventEmitter & {
    browser: () => unknown
    pages: () => unknown[]
    newCDPSession: (p: unknown) => Promise<unknown>
    newPage: () => Promise<unknown>
    close: ReturnType<typeof vi.fn>
  }) | null = null

  const spawnSession = () => {
    pages = [createMockPage({ targetId: `main-${instanceCounter + 1}`, windowId: 100, url: 'https://main.example/' })]
    const browserCdp = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string, params?: { targetId?: string; url?: string }) => {
        if (method === 'Browser.setDownloadBehavior') return {}
        if (method === 'Browser.getWindowForTarget' && params?.targetId) {
          const found = pagesByTargetId.get(params.targetId)
          return { windowId: found?.windowId ?? 100 }
        }
        if (method === 'Target.createTarget') {
          const created = createMockPage({ url: params?.url ?? 'about:blank' })
          pages.push(created)
          return { targetId: created.targetId }
        }
        return {}
      }),
      detach: vi.fn(async () => undefined),
    })
    const browser = Object.assign(new EventEmitter(), {
      newBrowserCDPSession: async () => browserCdp,
      close: vi.fn(async () => undefined),
    })
    const context = Object.assign(new EventEmitter(), {
      browser: () => browser,
      pages: () => pages.map((p) => p.page),
      newCDPSession: async (p: unknown) => {
        const match = pages.find((item) => item.page === p)
        if (!match) throw new Error('missing mock page')
        return match.cdp
      },
      newPage: async () => {
        const created = createMockPage()
        pages.push(created)
        return created.page
      },
      close: vi.fn(async () => undefined),
    })
    activeContext = context
    return {
      context: context as never,
      instanceId: `local-inst-${++instanceCounter}`,
      browserVersion: { userAgent: 'Mozilla/5.0 Chrome/135.0.0.0', product: 'Chrome/135.0.0.0' },
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      isGoogleChrome: true,
    }
  }

  const manager = {
    profileDir: '/tmp/hachimi-mock-profile',
    getMode: () => 'headless' as const,
    getContext: () => activeContext,
    launch: vi.fn(async () => spawnSession()),
    close: vi.fn(async () => undefined),
  } as unknown as LocalBrowserManager

  return { manager, pagesByTargetId }
}

async function waitForWsMessage(ws: WebSocket, predicate: (msg: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: unknown) => {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (predicate(parsed)) {
        ws.off('message', onMessage)
        ws.off('close', onClose)
        ws.off('error', onError)
        resolve(parsed)
      }
    }
    const onClose = () => {
      ws.off('message', onMessage)
      reject(new Error('WebSocket closed before expected message'))
    }
    const onError = (err: Error) => {
      ws.off('message', onMessage)
      reject(err)
    }
    ws.on('message', onMessage)
    ws.once('close', onClose)
    ws.once('error', onError)
  })
}

describe('Phase 3: scope-level takeover, screencast fanout, /ws/browser & capabilities', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.useRealTimers()
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('supports scope-level concurrent takeover without blocking other scopes or invalidating their Vault tx', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-scope-fence-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const { manager } = createMockLocalBrowserEnv()
    const controller = new DesktopScopeController({
      localBrowser: manager,
      lazyStart: false,
      files: new DesktopFileHandoff({ stateDir: dir, humanDownloadsDir: path.join(dir, 'Downloads') }),
    })
    cleanups.push(() => controller.close())
    await controller.start()
    expect(controller.focusStrategy).toBe('cdp-direct')

    await controller.activateScope({ scopeId: 'scope-a', ownerId: 'owner-a', label: 'Scope A', grantGen: 1 })
    await controller.activateScope({ scopeId: 'scope-b', ownerId: 'owner-b', label: 'Scope B', grantGen: 1 })
    const scopeA = controller.getScope('scope-a')!
    const scopeB = controller.getScope('scope-b')!
    const targetA = await controller.ensureWorkerWindow(scopeA)
    const targetB = await controller.ensureWorkerWindow(scopeB)
    await targetA.page.goto('https://example.com/a')
    await targetB.page.goto('https://example.com/b')

    const vaultTx = new DesktopVaultTransactionManager(controller)
    for (const [code, status] of [['desktop_fenced_for_human_takeover', 423], ['request_aborted', 499], ['cdp_disconnected', 503], ['target_owner_mismatch', 409]] as const) {
      const params = { scopeId: 'scope-b', grantGen: 1, signal: new AbortController().signal }
      const token = await vaultTx.inspect(params)
      const admission = vi.spyOn(controller, 'runInScope').mockRejectedValueOnce(new DesktopDaemonError(code, status))
      const filled = vaultTx.fill({ ...params, tokenId: token.tokenId, expectedOrigin: 'https://example.com',
        fields: { username: 'u', password: 'p', submitSelector: 'button' } })
      if (code === 'target_owner_mismatch') await expect(filled).resolves.toMatchObject({ status: 'stale_context' })
      else await expect(filled).rejects.toMatchObject({ code, status })
      admission.mockRestore()
    }
    const tokenB = await vaultTx.inspect({ scopeId: 'scope-b', grantGen: 1, signal: new AbortController().signal })
    const tokenA = await vaultTx.inspect({ scopeId: 'scope-a', grantGen: 1, signal: new AbortController().signal })

    // Fence Scope A for human takeover.
    const fenceA = await controller.controlFence({
      controllerEpoch: 0,
      controlSeq: 1,
      browserEpoch: 1,
      leaseId: 10,
      targetScopeId: 'scope-a',
      expectedOwnerId: 'owner-a',
      expectedIncarnation: scopeA.incarnation,
    })
    expect(fenceA.activeXid).toBeNull()
    expect(fenceA.boundTargetId).toBeTruthy()
    expect(controller.isScopeFenced('scope-a')).toBe(true)
    expect(controller.isScopeFenced('scope-b')).toBe(false)

    // Scope A worker operation must wait until unfenced or abort when signal aborts.
    const abortA = new AbortController()
    let scopeARan = false
    const pendingA = controller.runInScope('scope-a', 1, abortA.signal, async () => {
      scopeARan = true
      return 'ran'
    })
    await Promise.resolve()
    expect(scopeARan).toBe(false)

    // Scope B worker operation executes immediately AND Scope B's Vault fill succeeds!
    const ranB = await controller.runInScope('scope-b', 1, new AbortController().signal, async () => 'scope-b-ok')
    expect(ranB).toBe('scope-b-ok')
    const fillB = await vaultTx.fill({
      tokenId: tokenB.tokenId,
      scopeId: 'scope-b',
      grantGen: 1,
      expectedOrigin: 'https://example.com',
      fields: { username: 'u', password: 'p' },
      signal: new AbortController().signal,
    })
    expect(fillB.status).toBe('filled')

    vi.useFakeTimers()
    const busy = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const runningB = controller.runInScope('scope-b', 1, abortA.signal, async () => {
      entered.resolve()
      await busy.promise
    })
    await entered.promise
    const switching = controller.controlFocus({
      controllerEpoch: 0, controlSeq: 2, browserEpoch: 1, leaseId: 10, targetScopeId: 'scope-b',
    })
    const timeout = expect(switching).rejects.toMatchObject({ code: 'worker_drain_timeout' })
    await vi.advanceTimersByTimeAsync(10_000)
    await timeout
    busy.resolve()
    await runningB
    await controller.controlFocus({
      controllerEpoch: 0, controlSeq: 3, browserEpoch: 1, leaseId: 10, targetScopeId: 'scope-a',
    })
    expect(scopeARan).toBe(false)
    expect(controller.isScopeFenced('scope-b')).toBe(false)
    vi.useRealTimers()

    // Switching focus to Scope B wakes Scope A waiters and fences Scope B;
    // Scope A's Vault token was invalidated by Scope A takeover.
    await controller.controlFocus({
      controllerEpoch: 0,
      controlSeq: 4,
      browserEpoch: 1,
      leaseId: 10,
      targetScopeId: 'scope-b',
      expectedOwnerId: 'owner-b',
      expectedIncarnation: scopeB.incarnation,
    })
    expect(await pendingA).toBe('ran')
    expect(scopeARan).toBe(true)
    expect(controller.isScopeFenced('scope-b')).toBe(true)

    const fillA = await vaultTx.fill({
      tokenId: tokenA.tokenId,
      scopeId: 'scope-a',
      grantGen: 1,
      expectedOrigin: 'https://example.com',
      fields: { username: 'u', password: 'p' },
      signal: new AbortController().signal,
    })
    expect(fillA).toMatchObject({ status: 'stale_context', reason: 'takeover_occurred' })

    await controller.controlUnfence({ controllerEpoch: 0, controlSeq: 5, browserEpoch: 1, leaseId: 10 })
    expect(controller.isScopeFenced('scope-b')).toBe(false)

    const closing = Promise.withResolvers<void>()
    scopeB.lastActiveAtMs = 0
    const eviction = evictIdleWorkerScopesHelper({
      scopes: new Map([[scopeB.scopeId, scopeB]]), scopeIdleTtlMs: 60_000, maxWorkerScopes: 16,
      protectedFromEviction: () => false, closeScopeWindows: () => closing.promise,
      files: new DesktopFileHandoff({ stateDir: dir, humanDownloadsDir: path.join(dir, 'Downloads') }),
    })
    await expect(controller.runInScope(scopeB.scopeId, 1, abortA.signal, async () => 'ran'))
      .rejects.toMatchObject({ code: 'scope_grant_mismatch' })
    closing.resolve()
    await eviction
  })

  it.each([
    ['back', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry'],
    ['copy', 'Page.createIsolatedWorld', 'Runtime.evaluate'],
    ['reload', 'Browser.getWindowForTarget', 'Page.reload'],
  ] as const)('rechecks human control before the last %s command', async (kind, during, mutation) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-input-cutover-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const { manager, pagesByTargetId } = createMockLocalBrowserEnv()
    const controller = new DesktopScopeController({ localBrowser: manager, files: new DesktopFileHandoff({ stateDir: dir }) })
    cleanups.push(() => controller.close())
    const hub = new DesktopScreencastHub(controller)
    cleanups.push(() => hub.close())
    await controller.start()
    const control = { leaseId: 1, controllerEpoch: 0, browserEpoch: 1 }
    const fenced = await controller.controlFence({ ...control, targetScopeId: 'main', controlSeq: 1 })
    const send = pagesByTargetId.get(fenced.boundTargetId!)!.cdp.send
    const original = send.getMockImplementation()!
    send.mockClear().mockImplementation(async (method, params) => {
      if (method === during) await controller.controlUnfence({ ...control, controlSeq: 2 })
      return original(method, params)
    })
    await expect(hub.dispatchHumanInput({ ...control, scopeId: 'main', targetId: fenced.boundTargetId!, action: { kind } }))
      .rejects.toMatchObject({ code: 'fence_owner_mismatch' })
    expect(send.mock.calls.map(call => call[0])).not.toContain(mutation)
  })

  it('forbids 404 fallback to browser_evaluate when strictVaultTransaction is true', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-strict-vault-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const keys = path.join(dir, 'keys.json')
    await fs.writeFile(keys, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const db = openDatabase(':memory:')
    cleanups.push(() => db.close())
    const vault = createVaultStore(dir, keys)
    const entries = vaultEntries(db, vault, () => undefined)
    const { id } = entries.create({
      kind: 'login', label: 'Test', siteOrigin: 'https://login.example', username: 'alice', password: 'secret',
    })
    const upstream = { callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'HACHIMI_VAULT=https://login.example' }] })), close: async () => {}, listTools: async () => [] }
    const control = {
      vaultInspect: vi.fn(async () => { throw new DesktopControlHttpError(404, 'not_found') }),
      vaultFill: vi.fn(),
    }

    await expect(fillVaultBrowser(
      db, vault, upstream, 'browser_fill_vault_login', { credentialId: id },
      new AbortController().signal, () => undefined,
      { scopeId: 'scope-a', grantGen: 1, strictVaultTransaction: true, control },
    )).rejects.toThrow('vault_browser_inspect_failed')
    expect(upstream.callTool).not.toHaveBeenCalled()
  })

  it('fans out screencast per target, acks frames, enforces input validation, and serves /ws/browser + capabilities', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-ws-browser-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const { manager, pagesByTargetId } = createMockLocalBrowserEnv()
    const controller = new DesktopScopeController({
      localBrowser: manager,
      lazyStart: false,
      files: new DesktopFileHandoff({ stateDir: dir, humanDownloadsDir: path.join(dir, 'Downloads') }),
    })
    controller.setSecurityPolicy({ deniedPorts: [18787] })
    const screencastHub = new DesktopScreencastHub(controller)
    const daemonServer = createDesktopDaemonServer({ controller, screencast: screencastHub })
    const sockPath = path.join(dir, 'daemon.sock')
    await daemonServer.listenUnix(sockPath)
    cleanups.push(async () => {
      await daemonServer.close()
      await controller.close()
    })
    await controller.start()

    // Activate worker scope & create retained window (then revoke with closeWindows: false).
    await controller.activateScope({ scopeId: 'worker-retained', ownerId: 'w-ret', label: 'Retained', grantGen: 1 })
    const retainedScope = controller.getScope('worker-retained')!
    const retainedTarget = await controller.ensureWorkerWindow(retainedScope)
    await controller.revokeScope({ scopeId: 'worker-retained', grantGen: 1, closeWindows: false })
    expect(retainedScope.grantActive).toBe(false)

    // Verify ScreencastHub deduplicates startScreencast across 2 subscribers & acks frames.
    const events1: unknown[] = []
    const events2: unknown[] = []
    const unsub1 = await screencastHub.subscribe({ scopeId: 'main' }, (ev) => events1.push(ev))
    const unsub2 = await screencastHub.subscribe({ scopeId: 'main' }, (ev) => events2.push(ev))
    const mainTargetRecord = pagesByTargetId.get('main-1')!
    const startCalls = mainTargetRecord.cdp.send.mock.calls.filter((call) => call[0] === 'Page.startScreencast')
    expect(startCalls).toHaveLength(1)
    mainTargetRecord.cdp.emit('Page.screencastFrame', {
      data: Buffer.from('live-jpeg').toString('base64'),
      sessionId: 99,
      metadata: { offsetTop: 0, pageScaleFactor: 1, deviceWidth: 1280, deviceHeight: 800, scrollOffsetX: 0, scrollOffsetY: 0 },
    })
    expect(mainTargetRecord.cdp.send).toHaveBeenCalledWith('Page.screencastFrameAck', { sessionId: 99 })
    expect(events1.some((e) => (e as { type: string }).type === 'frame')).toBe(true)
    expect(events2.some((e) => (e as { type: string }).type === 'frame')).toBe(true)
    unsub1()
    expect(mainTargetRecord.cdp.send.mock.calls.filter((call) => call[0] === 'Page.stopScreencast')).toHaveLength(0)
    unsub2()
    expect(mainTargetRecord.cdp.send.mock.calls.filter((call) => call[0] === 'Page.stopScreencast')).toHaveLength(1)

    const start = Promise.withResolvers<void>()
    const starting = Promise.withResolvers<void>()
    const send = mainTargetRecord.cdp.send.getMockImplementation()!
    mainTargetRecord.cdp.send.mockImplementation(async (...args) => {
      if (args[0] === 'Page.startScreencast') { starting.resolve(); await start.promise }
      return send(...args)
    })
    const failedSubscribers = [1, 2].map(() => screencastHub.subscribe({ scopeId: 'main' }, vi.fn()))
    const failures = Promise.all(failedSubscribers.map(wait => expect(wait).rejects.toThrow('start failed')))
    await starting.promise
    start.reject(new Error('start failed'))
    await failures
    mainTargetRecord.cdp.send.mockImplementation(send)

    // Wire gateway lease + HTTP/WS server with /ws/browser and /api/desktop/capabilities.
    const db = openDatabase(':memory:')
    cleanups.push(() => db.close())
    const auth = createAuth('owner-secret', db)
    const events = createGatewayEvents()
    const control = createDesktopControlClient(`unix://${sockPath}`)
    const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), {
      control,
      controllerEpoch: 1,
      transport: 'screencast',
      onStateChanged: (revision) => events.ephemeral({ type: 'desktop.updated', revision }),
    })
    await lease.startDaemonSync(new AbortController().signal)
    cleanups.push(() => lease.close())
    const pairing = createPairingService(db, { publicOrigin: 'https://hachimi.test' }, async (id) => {
      auth.disconnect(id)
      lease.revoke(id)
    })

    const gatewayMock = {
      auth,
      desktop: lease,
      pairing,
      localMode: false,
      interactiveEnabled: true,
      desktopCapabilities: () => ({
        transport: 'screencast' as const,
        nativeWindowSupported: false,
        browserMode: lease.getBrowserMode(),
      }),
    } as unknown as Gateway

    const httpServer = createServer(createRestHandler(gatewayMock))
    const closeWs = attachWebSocket(httpServer, gatewayMock)
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    cleanups.push(async () => {
      closeWs()
      httpServer.closeAllConnections()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    })
    const addr = httpServer.address()
    if (!addr || typeof addr === 'string') throw new Error('missing port')
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const wsBase = `ws://127.0.0.1:${addr.port}`

    // 1. Capabilities endpoint.
    const capRes = await fetch(`${baseUrl}/api/desktop/capabilities`, { headers: { authorization: 'Bearer owner-secret' } })
    expect(capRes.status).toBe(200)
    expect(desktopCapabilitiesSchema.parse(await capRes.json())).toEqual({
      transport: 'screencast',
      nativeWindowSupported: false,
      browserMode: 'headless',
    })

    // 2. Pair a real device for takeover + concurrent view, and test concurrent Worker on other scope!
    const createdCode = pairing.create({ label: 'iPhone', role: 'device', url: 'https://hachimi.test' }, { source: 'ops' })
    const redeemed = pairing.redeem({ code: createdCode.code, deviceName: 'iPhone' })
    if (!redeemed) throw new Error('Expected pairing redeem to succeed')

    // Issue view ticket (for paired device too, so we verify revocation closes both view & takeover) & takeover ticket on retained worker window.
    const viewTicketRes = await fetch(`${baseUrl}/api/desktop/ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${redeemed.bearerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'mac-view', mode: 'view', protocol: 2, scopeId: 'main' }),
    })
    const viewTicket = desktopTicketV2ResponseSchema.parse(await viewTicketRes.json())

    const takeoverTicketRes = await fetch(`${baseUrl}/api/desktop/ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${redeemed.bearerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: redeemed.deviceId, mode: 'takeover', protocol: 2, scopeId: 'worker-retained' }),
    })
    const takeoverTicket = desktopTicketV2ResponseSchema.parse(await takeoverTicketRes.json())
    expect(takeoverTicket.scopeId).toBe('worker-retained')
    expect(lease.acquireAgent('other-worker', 'scope-other').status).toBe('acquired')
    expect(lease.acquireAgent('same-worker', 'worker-retained').status).toBe('manual')

    // Connect view WS: receives meta & frame, can switch to worker-retained independently, rejects input.
    const viewWs = new WebSocket(`${wsBase}/ws/browser?ticket=${viewTicket.ticket}`)
    cleanups.push(() => viewWs.close())
    const viewMeta = await waitForWsMessage(viewWs, (m) => m.type === 'meta')
    expect(viewMeta.scopeId).toBe('main')
    viewWs.send(JSON.stringify({ type: 'subscribe', scopeId: 'worker-retained' }))
    const switchedViewMeta = await waitForWsMessage(viewWs, (m) => m.type === 'meta' && m.scopeId === 'worker-retained')
    expect(switchedViewMeta.targetId).toBe(retainedTarget.targetId)
    viewWs.send(JSON.stringify({ type: 'input', seq: 1, action: { kind: 'insert_text', text: 'nope' } }))
    const viewInputDenied = await waitForWsMessage(viewWs, (m) => m.type === 'input_result' && m.seq === 1)
    expect(viewInputDenied).toEqual({ type: 'input_result', seq: 1, ok: false, error: 'view_mode_input_forbidden' })

    // Connect takeover WS: dispatches insert_text, copy, select_inspect, select_set; blocks forbidden local port!
    const takeoverWs = new WebSocket(`${wsBase}/ws/browser?ticket=${takeoverTicket.ticket}`)
    cleanups.push(() => takeoverWs.close())
    const takeoverMeta = await waitForWsMessage(takeoverWs, (m) => m.type === 'meta')
    expect(takeoverMeta.scopeId).toBe('worker-retained')

    // Wait until lease transitions to connected (gate open).
    await new Promise<void>((resolve) => {
      const check = () => {
        if (lease.getActiveLease()?.state === 'connected') return resolve()
        setImmediate(check)
      }
      check()
    })

    const blocked = Promise.withResolvers<never>()
    const dispatch = vi.spyOn(control, 'dispatchInput').mockImplementationOnce(() => blocked.promise)
    const moves = [1, 2, 3].map(x => ({ kind: 'mouse', type: 'mouseMoved', x, y: 0 }))
    const acks = [80, 81, 82, 83].map(seq => waitForWsMessage(takeoverWs, m => m.type === 'input_result' && m.seq === seq))
    for (const [index, action] of [{ kind: 'insert_text', text: 'first' }, ...moves].entries()) {
      takeoverWs.send(JSON.stringify({ type: 'input', seq: 80 + index, action }))
    }
    await Promise.all(acks.slice(1, 3))
    expect(dispatch).toHaveBeenCalledTimes(1)
    blocked.reject(new Error('one input failed'))
    expect(await acks[0]).toMatchObject({ ok: false })
    expect(await acks[3]).toMatchObject({ ok: true })
    expect(dispatch.mock.calls[1]?.[0].action).toEqual(moves.at(-1))
    const delayed = Promise.withResolvers<Awaited<ReturnType<typeof control.dispatchInput>>>()
    dispatch.mockImplementationOnce(() => delayed.promise)
    const queued = waitForWsMessage(takeoverWs, m => m.type === 'input_result' && m.seq === 85)
    const received = waitForWsMessage(takeoverWs, m => m.type === 'error' && m.code === 'invalid_json')
    for (const seq of [84, 85]) takeoverWs.send(JSON.stringify({ type: 'input', seq, action: { kind: 'reload' } }))
    takeoverWs.send('{')
    await received
    const priorCalls = dispatch.mock.calls.length
    const expiredLease = vi.spyOn(lease, 'getActiveLease').mockReturnValue(null)
    delayed.resolve({ ok: true })
    expect(await queued).toMatchObject({ ok: false, error: 'desktop_lease_not_ready' })
    expect(dispatch.mock.calls).toHaveLength(priorCalls)
    expiredLease.mockRestore()
    dispatch.mockRestore()

    takeoverWs.send(JSON.stringify({ type: 'input', seq: 10, action: { kind: 'insert_text', text: '中文输入' } }))
    expect(await waitForWsMessage(takeoverWs, (m) => m.type === 'input_result' && m.seq === 10)).toEqual({
      type: 'input_result', seq: 10, ok: true,
    })

    takeoverWs.send(JSON.stringify({ type: 'input', seq: 11, action: { kind: 'copy' } }))
    expect(await waitForWsMessage(takeoverWs, (m) => m.type === 'input_result' && m.seq === 11)).toEqual({
      type: 'input_result', seq: 11, ok: true, data: { text: 'selected-text' },
    })

    takeoverWs.send(JSON.stringify({ type: 'input', seq: 12, action: { kind: 'select_inspect', x: 50, y: 60 } }))
    expect(await waitForWsMessage(takeoverWs, (m) => m.type === 'input_result' && m.seq === 12)).toMatchObject({
      type: 'input_result', seq: 12, ok: true, data: { found: true, multiple: false },
    })

    takeoverWs.send(JSON.stringify({ type: 'input', seq: 121, action: { kind: 'select_set', x: 50, y: 60, values: ['b'] } }))
    expect(await waitForWsMessage(takeoverWs, (m) => m.type === 'input_result' && m.seq === 121)).toMatchObject({
      type: 'input_result', seq: 121, ok: true, data: { updated: true },
    })

    for (const [seq, action] of [
      [122, { kind: 'mouse', type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 }],
      [123, { kind: 'wheel', x: 10, y: 20, deltaX: 0, deltaY: 120 }],
      [124, { kind: 'key', type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13 }],
      [125, { kind: 'ime_composition', text: 'nihao', selectionStart: 5, selectionEnd: 5 }],
      [126, { kind: 'back' }],
      [127, { kind: 'reload', ignoreCache: true }],
    ] as const) {
      takeoverWs.send(JSON.stringify({ type: 'input', seq, action }))
      expect(await waitForWsMessage(takeoverWs, (m) => m.type === 'input_result' && m.seq === seq)).toEqual({
        type: 'input_result', seq, ok: true,
      })
    }

    takeoverWs.send(JSON.stringify({ type: 'input', seq: 13, action: { kind: 'navigate', url: 'http://127.0.0.1:18787/secret' } }))
    const blockedNav = await waitForWsMessage(takeoverWs, (m) => m.type === 'input_result' && m.seq === 13)
    expect(blockedNav.ok).toBe(false)

    // Verify stale browserEpoch / scopeId rejection directly via dispatchHumanInput -> 409.
    await expect(screencastHub.dispatchHumanInput({
      leaseId: takeoverTicket.leaseId!,
      scopeId: 'worker-retained',
      targetId: retainedTarget.targetId,
      browserEpoch: 999,
      action: { kind: 'copy' },
    })).rejects.toMatchObject({ status: 409 })
    await expect(screencastHub.dispatchHumanInput({
      leaseId: takeoverTicket.leaseId!,
      scopeId: 'main',
      targetId: retainedTarget.targetId,
      browserEpoch: 1,
      action: { kind: 'copy' },
    })).rejects.toMatchObject({ status: 409 })

    // Revoking device disconnects both view & takeover WS immediately and releases lease.
    const viewClosed = once(viewWs, 'close')
    const takeoverClosed = once(takeoverWs, 'close')
    await pairing.revoke({ kind: 'legacy', id: 'legacy', role: 'owner' }, redeemed.deviceId)
    await Promise.all([viewClosed, takeoverClosed])
    expect(lease.getActiveLease()).toBeNull()

    // Native browser-mode switching endpoint is removed (always headless, returns 404).
    const modeRes = await fetch(`${baseUrl}/api/desktop/browser-mode`, {
      method: 'POST',
      headers: { authorization: 'Bearer owner-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'headless' }),
    })
    expect(modeRes.status).toBe(404)
  })

  it('returns vnc capabilities for VPS desktop and 404 when desktop is disabled', async () => {
    const auth = createAuth('owner')
    const vncLease = createDesktopLease(desktopTarget('127.0.0.1:5901'))
    cleanups.push(() => vncLease.close())

    const runCap = async (gateway: Gateway) => {
      const server = createServer(createRestHandler(gateway))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      try {
        const addr = server.address()
        if (!addr || typeof addr === 'string') throw new Error('missing port')
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/desktop/capabilities`, {
          headers: { authorization: 'Bearer owner' },
        })
        return { status: res.status, body: (await res.json()) as unknown }
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }

    const vncRes = await runCap({ auth, desktop: vncLease } as Gateway)
    expect(vncRes.status).toBe(200)
    expect(desktopCapabilitiesSchema.parse(vncRes.body)).toEqual({
      transport: 'vnc',
      nativeWindowSupported: false,
      browserMode: 'external',
    })

    const noDesktopRes = await runCap({ auth } as Gateway)
    expect(noDesktopRes.status).toBe(404)
  })

  it('emits meta on Page.navigatedWithinDocument, fails navigate on CDP errorText, and sanitizes Playwright stack errors over WS/SSE', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-screencast-nav-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const { manager, pagesByTargetId } = createMockLocalBrowserEnv()
    const controller = new DesktopScopeController({
      localBrowser: manager,
      lazyStart: false,
      files: new DesktopFileHandoff({ stateDir: dir }),
    })
    const screencastHub = new DesktopScreencastHub(controller)
    const daemonServer = createDesktopDaemonServer({ controller, screencast: screencastHub })
    const sockPath = path.join(dir, 'daemon.sock')
    await daemonServer.listenUnix(sockPath)
    cleanups.push(async () => {
      await daemonServer.close()
      await controller.close()
    })
    await controller.start()

    // 1. Page.navigatedWithinDocument emits meta for main frame only.
    const events: Array<{ type: string; url?: string }> = []
    const unsub = await screencastHub.subscribe({ scopeId: 'main' }, (ev) => events.push(ev as { type: string; url?: string }))
    cleanups.push(unsub)
    const mainTarget = pagesByTargetId.get('main-1')!
    mainTarget.cdp.emit('Page.navigatedWithinDocument', { frameId: 'subframe-ignored', url: 'https://main.example/#sub' })
    mainTarget.cdp.emit('Page.navigatedWithinDocument', { frameId: 'frame-main-1', url: 'https://main.example/#spa' })
    await expect.poll(() => events.some((e) => e.type === 'meta' && e.url === 'https://main.example/#spa')).toBe(true)
    expect(events.some((e) => e.type === 'meta' && e.url === 'https://main.example/#sub')).toBe(false)

    // 2. Page.navigate returning errorText rejects cleanly -> WS receives input_result ok: false.
    const auth = createAuth('owner-secret')
    const control = createDesktopControlClient(`unix://${sockPath}`)
    const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), {
      control,
      controllerEpoch: 1,
      transport: 'screencast',
    })
    await lease.startDaemonSync(new AbortController().signal)
    cleanups.push(() => lease.close())

    const gatewayMock = {
      auth,
      desktop: lease,
      localMode: false,
      interactiveEnabled: true,
    } as unknown as Gateway
    const httpServer = createServer(createRestHandler(gatewayMock))
    const closeWs = attachWebSocket(httpServer, gatewayMock)
    httpServer.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    cleanups.push(async () => {
      closeWs()
      httpServer.closeAllConnections()
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    })
    const addr = httpServer.address()
    if (!addr || typeof addr === 'string') throw new Error('missing port')

    const ticket = await lease.issueV2({ deviceId: 'mac', principalId: 'legacy', mode: 'takeover', scopeId: 'main' })
    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/browser?ticket=${ticket!.ticket}`)
    cleanups.push(() => ws.close())
    await waitForWsMessage(ws, (m) => m.type === 'meta')
    await expect.poll(() => lease.getActiveLease()?.state).toBe('connected')

    const origSend = mainTarget.cdp.send.getMockImplementation()!
    mainTarget.cdp.send.mockImplementation(async (method, params) => {
      if (method === 'Page.navigate') {
        return { frameId: 'frame-main-1', errorText: 'net::ERR_NAME_NOT_RESOLVED' }
      }
      return origSend(method, params)
    })
    ws.send(JSON.stringify({ type: 'input', seq: 77, action: { kind: 'navigate', url: 'https://missing.invalid/' } }))
    const navRes = await waitForWsMessage(ws, (m) => m.type === 'input_result' && m.seq === 77)
    expect(navRes).toEqual({
      type: 'input_result',
      seq: 77,
      ok: false,
      error: 'net::ERR_NAME_NOT_RESOLVED',
    })
    mainTarget.cdp.send.mockImplementation(origSend)

    // 3. Raw multi-line Playwright launch stack from screencast upstream is sanitized over WS error frame.
    const viewTicket = await lease.issueV2({ deviceId: 'mac-view', principalId: 'legacy', mode: 'view', scopeId: 'main' })
    const ensureSpy = vi.spyOn(controller, 'ensureBrowserReady').mockRejectedValueOnce(
      new Error('browserType.launchPersistentContext: failed\n--disable-features=Translate\nCall log:\n  - boom'),
    )
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    cleanups.push(() => stderrSpy.mockRestore())
    const errWs = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/browser?ticket=${viewTicket!.ticket}`)
    cleanups.push(() => errWs.close())
    const errFrame = await waitForWsMessage(errWs, (m) => m.type === 'error')
    expect(errFrame.code).toBe('internal_error')
    expect(typeof errFrame.message).toBe('string')
    expect(String(errFrame.message)).not.toContain('--disable-features')
    expect(String(errFrame.message)).not.toContain('\n')
    expect(String(errFrame.message).length).toBeLessThanOrEqual(160)
    ensureSpy.mockRestore()
  })
})

import fs from 'node:fs/promises'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopFileHandoff } from '../src/desktop-daemon/file-handoff.ts'
import { createDesktopDaemonServer } from '../src/desktop-daemon/http-server.ts'
import { DesktopVaultTransactionManager } from '../src/desktop-daemon/vault-tx.ts'
import { DesktopScopeController, type ScopeRecord } from '../src/desktop-daemon/scope-controller.ts'
import { allowedBrowserToolNames, DesktopToolsAdapter } from '../src/desktop-daemon/tools-adapter.ts'
import type { X11WindowController } from '../src/desktop-daemon/x11-client.ts'
import { waitForCdpEndpoint } from './support/cdp-readiness.ts'

function createFakeX11(): X11WindowController {
  return {
    available: false,
    async getClientList() { return [] },
    async getActiveWindow() { return null },
    async getSupportingWmCheck() { return null },
    async getWindowTitle() { return '' },
    async getTransientFor() { return null },
    close() {},
  }
}

describe('desktop-daemon security, file handoff & control invariants', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('forbids browser_run_code_unsafe in tool allowlist and rejects unscoped tools/call over HTTP MCP', async () => {
    expect(allowedBrowserToolNames.has('browser_run_code_unsafe')).toBe(false)
    expect(allowedBrowserToolNames.has('browser_snapshot')).toBe(true)
    expect(allowedBrowserToolNames.has('browser_click')).toBe(true)

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-daemon-test-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const files = new DesktopFileHandoff({
      stateDir: path.join(dir, 'state'),
      humanDownloadsDir: path.join(dir, 'Downloads'),
    })
    const controller = new DesktopScopeController({
      cdpEndpoint: 'http://127.0.0.1:9',
      x11: createFakeX11(),
      files,
    })
    const daemon = createDesktopDaemonServer({ controller })
    const { port } = await daemon.listen('127.0.0.1', 0)
    cleanups.push(async () => {
      await daemon.close()
      await controller.close()
    })

    const baseUrl = `http://127.0.0.1:${port}`
    // 1. Unscoped initialize + tools/list works for metadata discovery.
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(initRes.status).toBe(200)
    const sid = initRes.headers.get('mcp-session-id')
    expect(sid).toBeTruthy()

    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-session-id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
    expect(listed.result.tools.some((t) => t.name === 'browser_snapshot')).toBe(true)
    expect(listed.result.tools.some((t) => t.name === 'browser_run_code_unsafe')).toBe(false)

    // 2. Unscoped tools/call MUST be rejected with 403!
    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-session-id': sid! },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      }),
    })
    expect(callRes.status).toBe(403)
  })

  it('enforces controllerEpoch monotonicity on /control/reconcile and isolates scoped uploads & downloads vs main ~/Downloads', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-handoff-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const humanDownloads = path.join(dir, 'HumanDownloads')
    const files = new DesktopFileHandoff({
      stateDir: path.join(dir, 'state'),
      humanDownloadsDir: humanDownloads,
    })
    await files.init()

    const controller = new DesktopScopeController({
      cdpEndpoint: 'http://127.0.0.1:9',
      x11: createFakeX11(),
      files,
    })
    const daemon = createDesktopDaemonServer({ controller })
    const { port } = await daemon.listen('127.0.0.1', 0)
    cleanups.push(async () => {
      await daemon.close()
      await controller.close()
    })
    const baseUrl = `http://127.0.0.1:${port}`

    // Reconcile epoch 2 succeeds; stale epoch 1 rejected with 409!
    const rec2 = await fetch(`${baseUrl}/control/reconcile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ controllerEpoch: 2 }),
    })
    expect(rec2.status).toBe(200)
    const rec1 = await fetch(`${baseUrl}/control/reconcile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ controllerEpoch: 1 }),
    })
    expect(rec1.status).toBe(409)

    // Activate two scopes A and B and verify strict cross-scope isolation on staged uploads & downloads.
    const actA = await fetch(`${baseUrl}/control/scopes/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeId: 'scope-A', label: 'Worker A', ownerId: 'owner-A', grantGen: 1 }),
    })
    expect(actA.status).toBe(200)
    const actB = await fetch(`${baseUrl}/control/scopes/activate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeId: 'scope-B', label: 'Worker B', ownerId: 'owner-B', grantGen: 1 }),
    })
    expect(actB.status).toBe(200)
    const headers = { 'content-type': 'application/json', 'x-hachimi-scope-id': 'scope-A', 'x-hachimi-scope-grant-gen': '1' }
    const init = await fetch(baseUrl + '/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }) })
    const session = { 'mcp-session-id': init.headers.get('mcp-session-id')! }
    for (const invalid of [session, { ...headers, ...session, 'x-hachimi-scope-id': 'scope-B' }]) {
      expect((await fetch(baseUrl + '/mcp', { method: 'DELETE', headers: invalid })).status).toBe(403)
    }
    expect((await fetch(baseUrl + '/mcp', { method: 'POST', headers: { ...headers, ...session },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) })).status).toBe(200)
    expect((await fetch(baseUrl + '/mcp', { method: 'DELETE', headers: { ...headers, ...session } })).status).toBe(204)

    // Stage upload for scope A; verify file exists with exact bytes and cannot be resolved by scope B!
    const uploadRes = await fetch(`${baseUrl}/control/files/stage`, {
      method: 'POST',
      headers: {
        'x-hachimi-scope-id': 'scope-A',
        'x-hachimi-scope-grant-gen': '1',
        'x-hachimi-filename': encodeURIComponent('report.txt'),
      },
      body: Buffer.from('hello-scope-A'),
    })
    expect(uploadRes.status).toBe(200)
    const staged = (await uploadRes.json()) as { id: string; filePath: string }
    expect(files.resolveStagedUpload(staged.id, 'scope-A', 1)?.filePath).toBe(staged.filePath)
    expect(files.resolveStagedUpload(staged.id, 'scope-B', 1)).toBeNull()
    expect(await fs.readFile(staged.filePath, 'utf8')).toBe('hello-scope-A')

    // Simulate Worker A download vs main human download.
    const workerDl = files.recordDownloadStart({
      guid: 'guid-worker-1',
      url: 'https://example.test/a.bin',
      suggestedFilename: 'a.bin',
      owner: { scopeId: 'scope-A', grantGen: 1 },
    })
    expect(workerDl).not.toBeNull()
    await fs.writeFile(path.join(files.downloadsStagingDir, 'guid-worker-1'), Buffer.from('worker-bytes'))
    await files.recordDownloadProgress({ guid: 'guid-worker-1', state: 'completed', receivedBytes: 12, totalBytes: 12 })

    // Scope A can download its completed file; scope B gets 404!
    const dlA = await fetch(`${baseUrl}/control/files/downloads/${workerDl!.id}`, {
      headers: { 'x-hachimi-scope-id': 'scope-A', 'x-hachimi-scope-grant-gen': '1' },
    })
    expect(dlA.status).toBe(200)
    expect(await dlA.text()).toBe('worker-bytes')

    const dlB = await fetch(`${baseUrl}/control/files/downloads/${workerDl!.id}`, {
      headers: { 'x-hachimi-scope-id': 'scope-B', 'x-hachimi-scope-grant-gen': '1' },
    })
    expect(dlB.status).toBe(404)

    // Human main download moves atomically into ~/Downloads without exposing to workers.
    const mainDl = files.recordDownloadStart({
      guid: 'guid-main-1',
      url: 'https://example.test/human.pdf',
      suggestedFilename: 'human.pdf',
      owner: 'main',
    })
    expect(mainDl).toBeNull()
    await fs.writeFile(path.join(files.downloadsStagingDir, 'guid-main-1'), Buffer.from('human-pdf-bytes'))
    await files.recordDownloadProgress({ guid: 'guid-main-1', state: 'completed', receivedBytes: 15, totalBytes: 15 })
    expect(await fs.readFile(path.join(humanDownloads, 'human.pdf'), 'utf8')).toBe('human-pdf-bytes')

    // Revoking scope A cleans up its staged files and rejects stale grantGen!
    const revokeA = await fetch(`${baseUrl}/control/scopes/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scopeId: 'scope-A', grantGen: 1 }),
    })
    expect(revokeA.status).toBe(200)
    await expect(fs.stat(staged.filePath)).rejects.toThrow()
  })
})

it('serializes physical focus, rejects replay conflicts and resumes a surviving browser only after reconciliation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-authority-'))
  const activeWindow = 0x231
  let active = activeWindow
  let transient: number | null = null
  const x11: X11WindowController = { ...createFakeX11(), available: true,
    getClientList: async () => [activeWindow, activeWindow + 1], getActiveWindow: async () => active, getTransientFor: async () => transient }
  const files = new DesktopFileHandoff({ stateDir: dir })
  const controller = new DesktopScopeController({ files, x11, cdpEndpoint: 'http://127.0.0.1:9', focusVerifyTimeoutMs: 0 })
  const page = Object.assign(new EventEmitter(), { isClosed: () => false, url: () => 'about:blank' })
  const bringToFront = vi.fn(async () => {})
  const cdp = Object.assign(new EventEmitter(), { send: async (method: string) => {
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'start' } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame', loaderId: 'doc' } } }
    if (method === 'Browser.getWindowForTarget') return { windowId: 3 }
    if (method === 'Page.bringToFront') return bringToFront()
    return {}
  } })
  const context = Object.assign(new EventEmitter(), { pages: () => [page], newCDPSession: async () => cdp })
  const browser = Object.assign(new EventEmitter(), { contexts: () => [context], newBrowserCDPSession: async () => cdp, close: async () => {} })
  const connect = vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser)
  const version = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ webSocketDebuggerUrl: 'ws://localhost/devtools/browser/survivor' }))
  try {
    await controller.start()
    expect(controller.daemonInstanceId).toMatch(/^[0-9a-f-]{36}$/iu)
    expect(controller.getStatus().daemonInstanceId).toBe(controller.daemonInstanceId)
    const viewsChanged = vi.fn()
    controller.events.on('event', (event) => {
      if (event.type === 'views_changed') viewsChanged(event)
    })
    page.emit('load')
    page.emit('load')
    expect(viewsChanged).not.toHaveBeenCalled()
    await expect.poll(() => viewsChanged.mock.calls.length, { timeout: 2_000 }).toBe(1)
    await controller.controlReconcile({ controllerEpoch: 3 })
    const params = { controllerEpoch: 3, controlSeq: 1, browserEpoch: 1, leaseId: 9, targetScopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 }
    const fence = await controller.controlFence(params)
    expect(await controller.controlFence(params)).toEqual(fence)
    expect(bringToFront).toHaveBeenCalledTimes(1)
    await expect(controller.controlFocus(params)).rejects.toMatchObject({ status: 409 })
    await expect(controller.controlUnfence(params)).rejects.toMatchObject({ status: 409 })
    expect((await controller.controlReconcile({ controllerEpoch: 3, allowEqualEpoch: true })).daemonFence).toBe('fenced')
    active += 7
    transient = activeWindow + 1
    expect(await controller.controlFocus({ ...params, controlSeq: 2 })).toMatchObject({ activeXid: active })
    transient = null
    await expect(controller.controlFocus({ ...params, controlSeq: 3 })).rejects.toMatchObject({ code: 'x11_focus_verification_failed' })
    transient = 199
    await expect(controller.controlFocus({ ...params, controlSeq: 4 })).rejects.toMatchObject({ code: 'x11_focus_verification_failed' })
    await expect(controller.controlFocus({ ...params, controlSeq: 5, expectedIncarnation: 1 })).rejects.toMatchObject({ status: 409 })
    await expect(controller.controlFocus({ ...params, controlSeq: 6, expectedOwnerId: 'different' })).rejects.toMatchObject({ status: 409 })
    active = activeWindow
    transient = null
    const dispatched = Promise.withResolvers<void>()
    const applied = Promise.withResolvers<void>()
    bringToFront.mockImplementationOnce(async () => { dispatched.resolve(); await applied.promise })
    const earlier = controller.controlFocus({ ...params, controlSeq: 7 })
    await dispatched.promise
    const later = controller.controlFocus({ ...params, controlSeq: 8 })
    const before = bringToFront.mock.calls.length
    await Promise.resolve()
    expect(bringToFront.mock.calls.length).toBe(before)
    applied.resolve()
    await Promise.all([earlier, later])
    await expect(controller.controlFocus({ ...params, controlSeq: 7 })).rejects.toMatchObject({ status: 409 })
    await expect(controller.controlUnfence({ ...params, controlSeq: 9, browserEpoch: 2 })).rejects.toMatchObject({ status: 409 })
    const lifted = await controller.controlUnfence({ ...params, controlSeq: 9 })
    expect(lifted.lifted).toBe(true)
    expect(await controller.controlUnfence({ ...params, controlSeq: 9 })).toEqual(lifted)
    await expect(controller.controlUnfence({ ...params, controlSeq: 9, restoreMain: true })).rejects.toMatchObject({ status: 409 })
    await controller.activateScope({ scopeId: 's', grantGen: 1, ownerId: 's', label: 'scope' })
    const run = () => controller.runInScope('s', 1, new AbortController().signal, async () => 'admitted')
    browser.emit('disconnected')
    await expect(run()).rejects.toMatchObject({ status: 503 })
    await controller.connectCdp()
    expect(controller.getStatus()).toMatchObject({ browserEpoch: 1, cdpConnected: true, daemonFence: 'cdp_suspended' })
    await expect(run()).rejects.toMatchObject({ status: 503 })
    await expect(controller.controlFocus({ ...params, controlSeq: 10 })).rejects.toMatchObject({ status: 503 })
    await expect(controller.controlReconcile({ controllerEpoch: 3, expectedTakeoverGen: 0 })).rejects.toMatchObject({ status: 409 })
    await controller.controlReconcile({ controllerEpoch: 3, expectedTakeoverGen: controller.getTakeoverGen(), retireThroughSeq: 10 })
    expect(await run()).toBe('admitted')
    const inFlight = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const prior = controller.runInScope('s', 1, new AbortController().signal, async () => { inFlight.resolve(); await finish.promise })
    await inFlight.promise
    const replacement = controller.activateScope({ scopeId: 's', grantGen: 2, ownerId: 's', label: 'follow-up' })
    expect(controller.getScope('s')?.grantGen).toBe(1)
    finish.resolve()
    await prior
    expect((await replacement).grantGen).toBe(2)
    expect((await controller.revokeScope({ scopeId: 's', grantGen: 1, closeWindows: true })).ignored).toBe(true)
    expect(controller.assertScopeGrant('s', 2).label).toBe('follow-up')
    await expect(run()).rejects.toMatchObject({ status: 403 })
    await expect(controller.controlFence(params)).rejects.toMatchObject({ status: 409 })
  } finally {
    connect.mockRestore()
    version.mockRestore()
    await controller.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})

it('denies cross-grant paths, consumes upload bytes once and cleans canceled and abandoned handles', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-file-consumer-'))
  const files = new DesktopFileHandoff({ stateDir: dir })
  try {
    const bytes = randomBytes(32)
    const upload = await files.stageUpload({ scopeId: 'files', grantGen: 2, filename: 'dynamic.bin', content: bytes })
    await expect(files.consumeUpload(upload.filePath, 'files', 1)).rejects.toThrow()
    await expect(files.consumeUpload(upload.id, 'other', 2)).rejects.toThrow()
    const payload = await files.consumeUpload(upload.id, 'files', 2)
    expect(payload.buffer).toEqual(bytes)
    await expect(fs.stat(upload.filePath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(files.consumeUpload(upload.id, 'files', 2)).rejects.toThrow()
    const abandoned = await files.stageUpload({ scopeId: 'files', grantGen: 2, filename: 'unused', content: bytes })
    const canceled = files.recordDownloadStart({ guid: 'canceled', suggestedFilename: 'cancel', url: '', owner: { scopeId: 'files', grantGen: 2 } })!
    await fs.writeFile(canceled.filePath, bytes)
    await files.recordDownloadProgress({ guid: canceled.guid, state: 'canceled', receivedBytes: bytes.length, totalBytes: 0 })
    await expect(files.readScopedDownload(canceled.id, 'files', 2)).rejects.toThrow('download_not_ready')
    await files.cleanupScope('files', 2)
    await expect(fs.stat(abandoned.filePath)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await files.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 30000)

async function withDaemonPage(run: (controller: DesktopScopeController, page: Page, scope: ScopeRecord) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-chrome-cdp-'))
  const profile = path.join(dir, 'chrome')
  const args = ['--remote-debugging-port=0']
  let context: BrowserContext | undefined
  let controller: DesktopScopeController | undefined
  try {
    context = await chromium.launchPersistentContext(profile, { args }).catch(() => chromium.launchPersistentContext(profile, { args, channel: 'chrome' }))
    const cdpEndpoint = await waitForCdpEndpoint(profile, context)
    controller = new DesktopScopeController({ cdpEndpoint, x11: createFakeX11(),
      files: new DesktopFileHandoff({ stateDir: dir, humanDownloadsDir: path.join(dir, 'Downloads') }) })
    await controller.start()
    const scope = await controller.activateScope({ scopeId: 'vault', ownerId: 'vault', label: 'vault', grantGen: 1 })
    const { page } = await controller.ensureWorkerWindow(scope)
    await run(controller, page, scope)
  } finally {
    await controller?.close()
    await context?.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
}

it('pins Vault tokens to the actual document, destination and grant and observes exactly one valid submission', () =>
  withDaemonPage(async (controller, page, scope) => {
    const origin = 'https://vault.test'
    const html = '<form action="/login"><input type="password"><button id="go">Go</button></form>'
    await page.route(origin + '/**', route => route.fulfill({ contentType: 'text/html', body: html }))
    await page.goto(origin)
    const vault = new DesktopVaultTransactionManager(controller)
    const params = { scopeId: scope.scopeId, grantGen: 1, signal: new AbortController().signal }
    const submit = (tokenId: string) => vault.fill({ ...params, tokenId, expectedOrigin: origin,
      fields: { username: 'u', password: randomBytes(18).toString('hex'), submitSelector: '#go' } })
    const submissions = () => page.evaluate(() => Number(document.documentElement.dataset.submits ?? 0))
    await page.evaluate(() => document.addEventListener('submit', e => {
      e.preventDefault()
      const data = document.documentElement.dataset
      data.submits = String(Number(data.submits ?? 0) + 1)
    }))
    const replaced = await vault.inspect(params)
    await page.evaluate(() => { document.body.innerHTML = document.body.innerHTML })
    expect(await submit(replaced.tokenId)).toMatchObject({ status: 'stale_context', submitted: false })
    for (const mutation of ['action', 'formaction', 'href', 'base'] as const) {
      await page.evaluate(body => { document.body.innerHTML = body }, mutation === 'href' ? html.replace('<button id="go">Go</button>', '<a id="go" href="/login">Go</a>') : html)
      const inspected = await vault.inspect(params)
      await page.evaluate(kind => {
        document.querySelector('input')!.addEventListener('input', () => {
          const foreign = 'https://elsewhere.test/'
          if (kind === 'action') document.forms[0]!.setAttribute('action', foreign)
          else if (kind === 'base') document.head.appendChild(document.createElement('base')).href = foreign
          else document.querySelector('#go')!.setAttribute(kind, foreign)
        })
      }, mutation)
      expect((await submit(inspected.tokenId)).submitted).toBe(false)
      expect((await submit(inspected.tokenId)).status).toBe('stale_context')
    }
    expect(await submissions()).toBe(0)
    await page.evaluate(body => { document.querySelector('base')?.remove(); document.body.innerHTML = body }, html)
    const valid = await vault.inspect(params)
    expect(await submit(valid.tokenId)).toMatchObject({ status: 'filled_password', submitted: true })
    expect((await submit(valid.tokenId)).status).toBe('stale_context')
    expect(await submissions()).toBe(1)
    const old = await vault.inspect(params)
    await controller.activateScope({ scopeId: scope.scopeId, ownerId: scope.ownerId, label: scope.label, grantGen: 2 })
    expect((await submit(old.tokenId)).status).toBe('stale_context')
    expect(await submissions()).toBe(1)
  }), 60000)

it('submits the exact staged bytes after the daemon file chooser returns and unlinks its staging file', () =>
  withDaemonPage(async (controller, page, scope) => {
    const received = Promise.withResolvers<Buffer>()
    const server = createServer((req, res) => {
      if (req.method === 'POST') {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => { received.resolve(Buffer.concat(chunks)); res.end('uploaded') })
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<form method="post" enctype="multipart/form-data"><input name="file" type="file"><button>Submit</button></form>')
    })
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('missing fixture port')
      await page.goto('http://127.0.0.1:' + addr.port)
      const bytes = randomBytes(73)
      const staged = await controller.files.stageUpload({ scopeId: scope.scopeId, grantGen: 1, filename: 'dynamic.bin', content: bytes })
      const chosen = page.waitForEvent('filechooser')
      await page.locator('input').click()
      await chosen
      await new DesktopToolsAdapter(controller).callTool({ name: 'browser_file_upload', scopeId: scope.scopeId, grantGen: 1,
        args: { stagedIds: [staged.id] }, signal: new AbortController().signal })
      await expect(fs.stat(staged.filePath)).rejects.toMatchObject({ code: 'ENOENT' })
      await page.getByText('Submit').click()
      const body = await received.promise
      expect(body.includes(Buffer.from('filename="dynamic.bin"'))).toBe(true)
      expect(body.includes(bytes)).toBe(true)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }), 30000)

it('derives verified X11 focusedScopeId via _NET_ACTIVE_WINDOW / WM_TRANSIENT_FOR and supports serialized controlViewFocus', async () => {
  const mainXid = 100
  const workerXid = 200
  const dialogXid = 201
  let activeXid: number | null = mainXid
  const titles = new Map<number, string>([[mainXid, 'Main Browser'], [workerXid, 'Worker Window']])
  const transients = new Map<number, number | null>([[dialogXid, workerXid]])

  const x11: X11WindowController = {
    available: true,
    getClientList: async () => [...titles.keys()],
    getActiveWindow: async () => activeXid,
    getSupportingWmCheck: async () => 1,
    getWindowTitle: async (id) => titles.get(id) ?? '',
    getTransientFor: async (id) => transients.get(id) ?? null,
    close() {},
  }

  const controller = new DesktopScopeController({ cdpEndpoint: 'http://127.0.0.1:9222', x11, focusVerifyTimeoutMs: 400 })
  const makePage = (targetId: string, windowId: number, url: string) => {
    let currentTitle = targetId
    const cdp = Object.assign(new EventEmitter(), {
      send: vi.fn(async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId } }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: `frame-${targetId}`, loaderId: 'doc' } } }
        if (method === 'Browser.getWindowForTarget') return { windowId }
        if (method === 'Page.bringToFront') {
          if (windowId === 2) activeXid = workerXid
          else activeXid = mainXid
          return {}
        }
        return {}
      }),
      detach: vi.fn(async () => undefined),
    })
    const page = Object.assign(new EventEmitter(), {
      isClosed: () => false,
      url: () => url,
      title: async () => currentTitle,
      goto: vi.fn(async () => null),
      route: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: unknown, arg: string | { title: string }) => {
        const prev = currentTitle
        currentTitle = typeof arg === 'string' ? arg : arg.title
        if (windowId === 2) titles.set(workerXid, currentTitle)
        return prev
      }),
    })
    return { targetId, windowId, cdp, page }
  }

  const mainRec = makePage('main-t', 1, 'https://main.test/')
  const workerRec = makePage('worker-t', 2, 'https://worker.test/')
  const pages = [mainRec.page]
  const context = Object.assign(new EventEmitter(), {
    pages: () => pages,
    newCDPSession: async (p: unknown) => (p === mainRec.page ? mainRec.cdp : workerRec.cdp),
  })
  const browserCdp = Object.assign(new EventEmitter(), {
    send: vi.fn(async (method: string, params?: { targetId?: string; url?: string }) => {
      if (method === 'Browser.getWindowForTarget') {
        return { windowId: params?.targetId === 'worker-t' ? 2 : 1 }
      }
      if (method === 'Target.createTarget') {
        const prefix = 'data:text/html,'
        if (params?.url?.startsWith(prefix)) {
          const decoded = decodeURIComponent(params.url.slice(prefix.length))
          const match = /<title>(.*?)<\/title>/u.exec(decoded)
          if (match?.[1]) titles.set(workerXid, match[1])
        }
        if (!pages.includes(workerRec.page)) pages.push(workerRec.page)
        return { targetId: 'worker-t' }
      }
      return {}
    }),
    detach: vi.fn(async () => undefined),
  })
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context],
    newBrowserCDPSession: async () => browserCdp,
    close: async () => undefined,
  })
  const connect = vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser)
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ webSocketDebuggerUrl: 'ws://localhost/devtools/browser/x11-test' }),
  )
  try {
    await controller.start()
    await controller.controlReconcile({ controllerEpoch: 1 })
    const scope = await controller.activateScope({ scopeId: 'worker-1', label: 'Worker 1', ownerId: 'owner-1', grantGen: 1 })
    await controller.createWorkerWindow(scope)

    // Transient dialog belonging to workerXid resolves verified focusedScopeId to 'worker-1'.
    activeXid = dialogXid
    expect((await controller.getVerifiedViewsStatus()).focusedScopeId).toBe('worker-1')
    expect((await controller.getVerifiedStatus()).focusedScopeId).toBe('worker-1')

    // Unattributable X11 active window falls back to tracked focusedScopeId.
    activeXid = null
    expect((await controller.getVerifiedViewsStatus()).focusedScopeId).toBe('main')

    // Read-only controlViewFocus focuses worker-1, verifies XID, and emits views_changed.
    const viewsChanged = vi.fn()
    controller.events.on('event', (ev) => {
      if (ev.type === 'views_changed') viewsChanged(ev)
    })
    const viewFocused = await controller.controlViewFocus({
      controllerEpoch: 1,
      controlSeq: 1,
      browserEpoch: 1,
      targetScopeId: 'worker-1',
      expectedOwnerId: 'owner-1',
      expectedIncarnation: scope.incarnation,
    })
    expect(viewFocused).toMatchObject({ ok: true, focusedScopeId: 'worker-1', activeXid: workerXid, controlSeq: 1 })
    expect(viewsChanged).toHaveBeenCalledWith(expect.objectContaining({ type: 'views_changed', focusedScopeId: 'worker-1' }))

    // Stale incarnation fails with 409.
    await expect(controller.controlViewFocus({
      controllerEpoch: 1,
      controlSeq: 2,
      browserEpoch: 1,
      targetScopeId: 'worker-1',
      expectedIncarnation: scope.incarnation + 99,
    })).rejects.toMatchObject({ status: 409 })

    // Fenced state blocks controlViewFocus with 409 desktop_fenced.
    await controller.controlFence({
      controllerEpoch: 1,
      controlSeq: 3,
      browserEpoch: 1,
      leaseId: 10,
      targetScopeId: 'main',
    })
    await expect(controller.controlViewFocus({
      controllerEpoch: 1,
      controlSeq: 4,
      browserEpoch: 1,
      targetScopeId: 'worker-1',
    })).rejects.toMatchObject({ status: 409, code: 'desktop_fenced' })
  } finally {
    connect.mockRestore()
    fetchSpy.mockRestore()
    await controller.close()
  }
})

it('waits for window.onload redirect in browser_navigate and returns the final page snapshot', () =>
  withDaemonPage(async (controller, _page, scope) => {
    const server = createServer((req, res) => {
      if (req.url === '/final') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><head><title>Final Rankings</title></head><body><h1>Final Rankings</h1><p>Top Entry Alpha</p></body></html>')
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>Transient Redirect</title></head><body><p>Bouncing soon</p><script>window.onload=function(){window.location.replace("/final")}</script></body></html>')
    })
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('missing fixture port')
      const tools = new DesktopToolsAdapter(controller)
      const result = await tools.callTool({
        scopeId: scope.scopeId,
        grantGen: scope.grantGen,
        name: 'browser_navigate',
        args: { url: `http://127.0.0.1:${addr.port}/bounce` },
        signal: new AbortController().signal,
      })
      expect(result.isError).toBeFalsy()
      const text = result.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')
      expect(text).toContain('Final Rankings')
      expect(text).toContain('Top Entry Alpha')
      expect(text).not.toContain('Transient Redirect')
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }), 30000)

it('verifies live page transitions and prevents infinite dynamic-DOM loops via /control/takeover/verify', () =>
  withDaemonPage(async (controller, page, scope) => {
    const site = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      if (req.url === '/ready') {
        res.end('<!doctype html><html><head><title>Ready Board</title></head><body><h1>Ready Board</h1><p>Model Zenith #1</p></body></html>')
        return
      }
      if (req.url === '/ticker') {
        res.end('<!doctype html><html><head><title>Live Ticker</title></head><body><div id="tick">Tick 1</div></body></html>')
        return
      }
      res.end('<!doctype html><html><head><title>Checking...</title></head><body><p>Please wait</p></body></html>')
    })
    const listening = once(site, 'listening')
    site.listen(0, '127.0.0.1')
    await listening
    const tools = new DesktopToolsAdapter(controller)
    const daemon = createDesktopDaemonServer({ controller, tools })
    const { port: daemonPort } = await daemon.listen('127.0.0.1', 0)
    try {
      const addr = site.address()
      if (!addr || typeof addr === 'string') throw new Error('missing fixture port')
      const siteBase = `http://127.0.0.1:${addr.port}`
      const daemonBase = `http://127.0.0.1:${daemonPort}`
      const verify = async () => {
        const res = await fetch(`${daemonBase}/control/takeover/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scopeId: scope.scopeId, grantGen: scope.grantGen }),
        })
        expect(res.status).toBe(200)
        return (await res.json()) as { alive: boolean; changed: boolean; url?: string; title?: string; snapshot?: string }
      }

      // (a) Page-side navigation from /transient to /ready
      const navTransient = await tools.callTool({
        scopeId: scope.scopeId,
        grantGen: scope.grantGen,
        name: 'browser_navigate',
        args: { url: `${siteBase}/transient` },
        signal: new AbortController().signal,
      })
      const transientText = navTransient.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')
      expect(transientText).toContain('Checking...')
      expect(transientText).toContain('Please wait')

      await Promise.all([
        page.waitForURL(`${siteBase}/ready`),
        page.evaluate(() => { window.location.assign('/ready') }),
      ])
      await page.waitForLoadState('load')

      const verifiedReady = await verify()
      expect(verifiedReady).toMatchObject({ alive: true, changed: true, title: 'Ready Board' })
      expect(verifiedReady.snapshot).toContain('Model Zenith #1')

      const verifiedStable = await verify()
      expect(verifiedStable).toMatchObject({ alive: true, changed: false })

      // (b) Dynamic DOM mutation on same URL/title (/ticker) settles after one confirmation
      await tools.callTool({
        scopeId: scope.scopeId,
        grantGen: scope.grantGen,
        name: 'browser_navigate',
        args: { url: `${siteBase}/ticker` },
        signal: new AbortController().signal,
      })
      const initialSnap = await tools.callTool({
        scopeId: scope.scopeId,
        grantGen: scope.grantGen,
        name: 'browser_snapshot',
        args: {},
        signal: new AbortController().signal,
      })
      expect(initialSnap.content.map(c => (c.type === 'text' ? c.text : '')).join('\n')).toContain('Tick 1')

      await page.evaluate(() => {
        document.getElementById('tick')!.textContent = 'Tick 2'
      })
      const firstTickVerify = await verify()
      expect(firstTickVerify).toMatchObject({ alive: true, changed: true })
      expect(firstTickVerify.snapshot).toContain('Tick 2')

      await page.evaluate(() => {
        document.getElementById('tick')!.textContent = 'Tick 3'
      })
      const secondTickVerify = await verify()
      expect(secondTickVerify).toMatchObject({ alive: true, changed: false })
    } finally {
      await daemon.close()
      site.closeAllConnections()
      await new Promise<void>(resolve => site.close(() => resolve()))
    }
  }), 30000)

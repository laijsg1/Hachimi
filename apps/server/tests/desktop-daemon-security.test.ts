import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopFileHandoff } from '../src/desktop-daemon/file-handoff.ts'
import {
  assertAllowedWorkerUrl, DesktopDaemonError, DesktopScopeController, isAllowedWorkerUrl, type ScopeRecord,
} from '../src/desktop-daemon/scope-controller.ts'
import { DesktopToolsAdapter } from '../src/desktop-daemon/tools-adapter.ts'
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

async function waitUntil(check: () => boolean | Promise<boolean>, label = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return
    await Promise.resolve()
    await new Promise<void>((resolve) => queueMicrotask(resolve))
    // Yield macrotask via immediate setImmediate so real I/O / CDP events progress without fixed delays.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function withDaemonPage(run: (ctx: {
  dir: string
  humanDownloadsDir: string
  controller: DesktopScopeController
  page: Page
  scope: ScopeRecord
}) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-daemon-sec-'))
  const profile = path.join(dir, 'chrome')
  const humanDownloadsDir = path.join(dir, 'Downloads')
  const args = ['--remote-debugging-port=0']
  let context: BrowserContext | undefined
  let controller: DesktopScopeController | undefined
  try {
    context = await chromium.launchPersistentContext(profile, { args })
      .catch(() => chromium.launchPersistentContext(profile, { args, channel: 'chrome' }))
    const cdpEndpoint = await waitForCdpEndpoint(profile, context)
    controller = new DesktopScopeController({
      cdpEndpoint,
      x11: createFakeX11(),
      files: new DesktopFileHandoff({ stateDir: path.join(dir, 'state'), humanDownloadsDir }),
    })
    await controller.start()
    const scope = await controller.activateScope({
      scopeId: 'worker-sec',
      ownerId: 'worker-sec',
      label: 'Worker Sec',
      grantGen: 1,
    })
    const { page } = await controller.ensureWorkerWindow(scope)
    await run({ dir, humanDownloadsDir, controller, page, scope })
  } finally {
    await controller?.close()
    await context?.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
}

describe('desktop-daemon slice 1 security & isolation fixes', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('validates worker URL schemes strictly and rejects local/internal schemes with 403', () => {
    expect(isAllowedWorkerUrl('https://example.com/a?b=1')).toBe(true)
    expect(isAllowedWorkerUrl('http://127.0.0.1:8080/login')).toBe(true)
    expect(isAllowedWorkerUrl('about:blank')).toBe(true)
    expect(() => assertAllowedWorkerUrl('https://example.com')).not.toThrow()
    expect(() => assertAllowedWorkerUrl('about:blank')).not.toThrow()

    for (const badUrl of [
      'file:///etc/passwd',
      'file:///var/lib/hachimi/desktop/Downloads/secret.txt',
      'chrome://settings',
      'chrome-extension://abcdef/popup.html',
      'view-source:https://example.com',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://example.com/1234',
      'ftp://example.com/file',
      'about:srcdoc',
      'about:blank#fragment',
      'not a valid url',
    ]) {
      expect(isAllowedWorkerUrl(badUrl)).toBe(false)
      expect(() => assertAllowedWorkerUrl(badUrl)).toThrowError(DesktopDaemonError)
      try {
        assertAllowedWorkerUrl(badUrl)
      } catch (err) {
        expect(err).toMatchObject({ code: 'forbidden_url_scheme', status: 403 })
      }
    }
  })

  it('blocks forbidden schemes in browser_navigate and bounces/refuses snapshots if a worker page lands on a disallowed URL', async () => {
    await withDaemonPage(async ({ dir, controller, page, scope }) => {
      const secretFile = path.join(dir, 'secret.txt')
      await fs.writeFile(secretFile, 'TOP_SECRET_LOCAL_TOKEN', 'utf8')
      const tools = new DesktopToolsAdapter(controller)
      const signal = new AbortController().signal

      expect(page.url()).toBe('about:blank')

      for (const badUrl of [
        `file://${secretFile}`,
        'chrome://version',
        'javascript:document.title="pwned"',
        'data:text/html,<h1>SECRET_DATA</h1>',
      ]) {
        await expect(tools.callTool({
          scopeId: scope.scopeId,
          grantGen: 1,
          name: 'browser_navigate',
          args: { url: badUrl },
          signal,
        })).rejects.toMatchObject({ code: 'forbidden_url_scheme', status: 403 })
        expect(page.url()).toBe('about:blank')
      }

      const server = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<html><head><title>Safe Page</title></head><body><button id="ok">OK</button></body></html>')
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      try {
        const addr = server.address()
        if (!addr || typeof addr === 'string') throw new Error('missing port')
        const navRes = await tools.callTool({
          scopeId: scope.scopeId,
          grantGen: 1,
          name: 'browser_navigate',
          args: { url: `http://127.0.0.1:${addr.port}/` },
          signal,
        })
        expect(navRes.content[0]).toMatchObject({ type: 'text' })
        expect((navRes.content[0] as { text: string }).text).toContain('Safe Page')

        // Open a new Worker-owned popup tab at an http URL, then force a disallowed data: navigation via CDP;
        // the worker guard must bounce it back to about:blank (non-trivial transition from http -> about:blank).
        const safeUrl = `http://127.0.0.1:${addr.port}/`
        const popupPromise = page.context().waitForEvent('page')
        await page.evaluate((targetUrl: string) => {
          const btn = document.getElementById('ok')!
          btn.addEventListener('click', () => {
            window.open(targetUrl, '_blank')
          }, { once: true })
        }, safeUrl)
        await page.click('#ok')
        const popup = await popupPromise
        await expect.poll(() => scope.targetIds.size, { timeout: 5_000 }).toBe(2)
        await expect.poll(() => popup.url(), { timeout: 5_000 }).toBe(safeUrl)
        const popupTarget = [...scope.targetIds]
          .map((id) => controller.getTarget(id))
          .find((t) => t && t.page === popup)!
        await popupTarget.cdp.send('Page.navigate', { url: 'data:text/html,<h1>POPUP_SECRET</h1>' })
        await expect.poll(() => popup.url(), { timeout: 5_000 }).toBe('about:blank')
        expect(popup.url()).toBe('about:blank')

        // Also simulate a target whose URL is somehow currently disallowed when tools are invoked.
        const tracked = controller.getTarget(scope.activeTargetId!)!
        const gotoSpy = vi.spyOn(tracked.page, 'goto').mockResolvedValue(null)
        const urlSpy = vi.spyOn(tracked.page, 'url').mockReturnValue('file:///etc/passwd')
        await expect(tools.callTool({
          scopeId: scope.scopeId,
          grantGen: 1,
          name: 'browser_snapshot',
          args: {},
          signal,
        })).rejects.toMatchObject({ code: 'forbidden_url_scheme', status: 403 })
        expect(gotoSpy).toHaveBeenCalledWith('about:blank', expect.objectContaining({ waitUntil: 'domcontentloaded' }))

        urlSpy.mockReturnValue('chrome://settings')
        await expect(tools.callTool({
          scopeId: scope.scopeId,
          grantGen: 1,
          name: 'browser_evaluate',
          args: { function: '() => document.body.innerText' },
          signal,
        })).rejects.toMatchObject({ code: 'forbidden_url_scheme', status: 403 })

        urlSpy.mockReturnValue('data:text/html,secret')
        await expect(tools.callTool({
          scopeId: scope.scopeId,
          grantGen: 1,
          name: 'browser_take_screenshot',
          args: {},
          signal,
        })).rejects.toMatchObject({ code: 'forbidden_url_scheme', status: 403 })

        urlSpy.mockRestore()
        gotoSpy.mockRestore()
        expect(page.url()).toContain(`http://127.0.0.1:${addr.port}`)
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  }, 30_000)

  it('attributes worker child iframe downloads to the worker scope and quarantines unresolved downloads', async () => {
    await withDaemonPage(async ({ humanDownloadsDir, controller, page, scope }) => {
      const payload = randomBytes(48)
      const server = createServer((req, res) => {
        if (req.url === '/iframe') {
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<a id="dl" href="/file" download="iframe-report.bin">Download</a>')
          return
        }
        if (req.url === '/file') {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="iframe-report.bin"',
          })
          res.end(payload)
          return
        }
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<iframe src="/iframe"></iframe>')
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      try {
        const addr = server.address()
        if (!addr || typeof addr === 'string') throw new Error('missing port')
        await page.goto(`http://127.0.0.1:${addr.port}/`)
        const iframeLink = page.frameLocator('iframe').locator('#dl')
        await iframeLink.waitFor({ state: 'visible' })
        await iframeLink.click()

        await expect.poll(() => {
          const list = controller.files.listScopeDownloads(scope.scopeId, 1)
          return list.some((entry) => entry.suggestedFilename === 'iframe-report.bin' && entry.state === 'completed')
        }, { timeout: 10_000 }).toBe(true)

        const downloads = controller.files.listScopeDownloads(scope.scopeId, 1)
        expect(downloads).toHaveLength(1)
        const readBack = await controller.files.readScopedDownload(downloads[0]!.id, scope.scopeId, 1)
        expect(readBack?.content).toEqual(payload)

        // Human Downloads directory must stay untouched!
        const humanFiles = await fs.readdir(humanDownloadsDir).catch(() => [])
        expect(humanFiles).toEqual([])
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  }, 30_000)

  it('tracks frame attach/detach lifecycles and quarantines unresolved downloads while allowing main downloads', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-frame-dl-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const humanDownloadsDir = path.join(dir, 'HumanDownloads')
    const files = new DesktopFileHandoff({
      stateDir: path.join(dir, 'state'),
      humanDownloadsDir,
    })
    await files.init()

    const controller = new DesktopScopeController({
      cdpEndpoint: 'http://127.0.0.1:9',
      x11: createFakeX11(),
      files,
    })

    const mainPage = Object.assign(new EventEmitter(), { isClosed: () => false, url: () => 'https://human.test/' })
    const workerPage = Object.assign(new EventEmitter(), {
      isClosed: () => false,
      url: () => 'https://worker.test/',
      mainFrame: () => ({ url: () => 'https://worker.test/' }),
    })

    const mainCdp = Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-main' } }
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'frame-main', loaderId: 'l1', url: 'https://human.test/' },
              childFrames: [{ frame: { id: 'frame-main-child', url: 'https://human.test/sub' } }],
            },
          }
        }
        if (method === 'Browser.getWindowForTarget') return { windowId: 10 }
        return {}
      },
    })
    const workerCdp = Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'target-worker' } }
        if (method === 'Page.getFrameTree') {
          return {
            frameTree: {
              frame: { id: 'frame-worker', loaderId: 'l2', url: 'https://worker.test/' },
              childFrames: [{ frame: { id: 'frame-worker-initial-child', url: 'https://worker.test/sub' } }],
            },
          }
        }
        if (method === 'Browser.getWindowForTarget') return { windowId: 20 }
        return {}
      },
    })

    const browserCdp = Object.assign(new EventEmitter(), {
      send: async (method: string, params?: { targetId?: string }) => {
        if (method === 'Browser.getWindowForTarget') {
          return { windowId: params?.targetId === 'target-worker' ? 20 : 10 }
        }
        return {}
      },
    })

    const context = Object.assign(new EventEmitter(), {
      pages: () => [mainPage],
      newCDPSession: async (p: Page) => (p === (workerPage as unknown as Page) ? workerCdp : mainCdp),
    })
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [context],
      newBrowserCDPSession: async () => browserCdp,
      close: async () => {},
    })

    const connectSpy = vi.spyOn(chromium, 'connectOverCDP').mockResolvedValue(browser as unknown as Browser)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ webSocketDebuggerUrl: 'ws://localhost/devtools/browser/test-frames' }),
    )

    try {
      await controller.start()
      await controller.controlReconcile({ controllerEpoch: 1 })
      await controller.activateScope({ scopeId: 'w1', label: 'W1', ownerId: 'w1', grantGen: 1 })

      // Simulate worker target attaching (via openerId from a worker-owned or direct attach path).
      // Emit Page.frameAttached / Page.frameDetached on main & verify unresolved frameId is quarantined.
      const trackedMain = controller.getTarget('target-main')!
      expect(trackedMain.frameIds.has('frame-main')).toBe(true)
      expect(trackedMain.frameIds.has('frame-main-child')).toBe(true)

      mainCdp.emit('Page.frameAttached', { frameId: 'frame-main-attached' })
      expect(trackedMain.frameIds.has('frame-main-attached')).toBe(true)

      mainCdp.emit('Page.frameDetached', { frameId: 'frame-main-attached' })
      expect(trackedMain.frameIds.has('frame-main-attached')).toBe(false)

      // Detaching mainFrameId must be ignored.
      mainCdp.emit('Page.frameDetached', { frameId: 'frame-main' })
      expect(trackedMain.frameIds.has('frame-main')).toBe(true)

      // 1. Confirmed main-scope child frame download -> moves to humanDownloadsDir.
      browserCdp.emit('Browser.downloadWillBegin', {
        guid: 'dl-main-child',
        frameId: 'frame-main-child',
        url: 'https://human.test/report.pdf',
        suggestedFilename: 'report.pdf',
      })
      await fs.writeFile(path.join(files.downloadsStagingDir, 'dl-main-child'), 'human-ok', 'utf8')
      browserCdp.emit('Browser.downloadProgress', {
        guid: 'dl-main-child',
        state: 'completed',
        receivedBytes: 8,
        totalBytes: 8,
      })
      await waitUntil(async () => {
        const list = await fs.readdir(humanDownloadsDir).catch((): string[] => [])
        return list.includes('report.pdf')
      }, 'main download delivery')
      expect(await fs.readFile(path.join(humanDownloadsDir, 'report.pdf'), 'utf8')).toBe('human-ok')

      // 2. Unresolved frameId download -> MUST be quarantined and NEVER land in humanDownloadsDir!
      browserCdp.emit('Browser.downloadWillBegin', {
        guid: 'dl-unknown-frame',
        frameId: 'unknown-detached-frame',
        url: 'https://evil.test/payload.exe',
        suggestedFilename: 'payload.exe',
      })
      const quarantinedStaged = path.join(files.downloadsStagingDir, 'dl-unknown-frame')
      await fs.writeFile(quarantinedStaged, 'quarantined-bytes', 'utf8')
      browserCdp.emit('Browser.downloadProgress', {
        guid: 'dl-unknown-frame',
        state: 'completed',
        receivedBytes: 17,
        totalBytes: 17,
      })
      await waitUntil(async () => {
        try {
          await fs.stat(quarantinedStaged)
          return false
        } catch {
          return true
        }
      }, 'quarantined download unlink')
      expect(await fs.readdir(humanDownloadsDir)).toEqual(['report.pdf'])
    } finally {
      connectSpy.mockRestore()
      fetchSpy.mockRestore()
      await controller.close()
    }
  })

  it.each(['browser_resize', 'browser_navigate'])('tracks physical settlement and preempts navigation for %s', async name => {
    await withDaemonPage(async ({ controller, page, scope }) => {
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const abort = new AbortController()
      const target = await controller.ensureWorkerWindow(scope)
      const stop = vi.spyOn(target.cdp, 'send')
      const snapshot = vi.spyOn(page, 'ariaSnapshot')
      const action = async () => { entered.resolve(); await finish.promise }
      if (name === 'browser_resize') vi.spyOn(page, 'setViewportSize').mockImplementation(action)
      else vi.spyOn(page, 'goto').mockImplementation(async () => { await action(); return null })
      const run = new DesktopToolsAdapter(controller).callTool({ scopeId: scope.scopeId, grantGen: 1, name,
        args: name === 'browser_resize' ? { width: 640, height: 480 } : { url: 'https://example.test' }, signal: abort.signal })
      await entered.promise
      abort.abort()
      expect(scope.inFlightOps).toBe(1)
      if (name === 'browser_navigate') expect(stop).toHaveBeenCalledWith('Page.stopLoading')
      finish.resolve()
      if (name === 'browser_navigate') await expect(run).rejects.toMatchObject({ code: 'request_aborted' })
      else await run
      expect(scope.inFlightOps).toBe(0)
      expect(snapshot).not.toHaveBeenCalled()
    })
  }, 30_000)

  it('bounds stuck browser_evaluate with timeout and aborts stuck eval/wait promptly on controlFence and revokeScope', async () => {
    await withDaemonPage(async ({ controller, page, scope }) => {
      // 1. Bounded evaluateTimeoutMs rejects hung Promise without breaking subsequent evals.
      const fastTimeoutTools = new DesktopToolsAdapter(controller, { evaluateTimeoutMs: 120 })
      await expect(fastTimeoutTools.callTool({
        scopeId: scope.scopeId,
        grantGen: 1,
        name: 'browser_evaluate',
        args: { function: '() => new Promise(() => {})' },
        signal: new AbortController().signal,
      })).rejects.toMatchObject({ code: 'evaluate_timeout', status: 504 })

      const okRes = await fastTimeoutTools.callTool({
        scopeId: scope.scopeId,
        grantGen: 1,
        name: 'browser_evaluate',
        args: { function: '() => 21 * 2' },
        signal: new AbortController().signal,
      })
      expect((okRes.content[0] as { text: string }).text).toContain('42')

      // 2. controlFence (human takeover) aborts a stuck browser_evaluate after grace period and drains cleanly.
      await controller.controlReconcile({ controllerEpoch: 1 })
      const tools = new DesktopToolsAdapter(controller, { evaluateTimeoutMs: 15_000 })
      const evalStarted = Promise.withResolvers<void>()
      await page.exposeFunction('__notifyEvalStarted', () => evalStarted.resolve())

      const hungEvalPromise = tools.callTool({
        scopeId: scope.scopeId,
        grantGen: 1,
        name: 'browser_evaluate',
        args: { function: '() => { window.__notifyEvalStarted(); return new Promise(() => {}) }' },
        signal: new AbortController().signal,
      })
      // Attach catch early to avoid transient unhandled rejection warning before assertion.
      hungEvalPromise.catch(() => undefined)
      await evalStarted.promise

      const fenceRes = await controller.controlFence({
        controllerEpoch: 1,
        controlSeq: 1,
        browserEpoch: controller.getBrowserEpoch(),
        leaseId: 101,
        targetScopeId: 'main',
        drainTimeoutMs: 500,
      }).catch((err: unknown) => err)
      // x11 is unavailable in headless test, so focusAndVerifyScope throws x11_unavailable AFTER drain succeeded!
      expect(fenceRes).toMatchObject({ code: 'x11_unavailable' })
      await expect(hungEvalPromise).rejects.toMatchObject({ code: 'desktop_fenced_for_human_takeover', status: 423 })

      // Reconcile/unfence back to open for next check.
      await controller.controlUnfence({
        controllerEpoch: 1,
        controlSeq: 2,
        browserEpoch: controller.getBrowserEpoch(),
        leaseId: 101,
      })

      // 3. revokeScope aborts a stuck infinite-loop browser_evaluate via Runtime.terminateExecution.
      const loopStarted = Promise.withResolvers<void>()
      await page.exposeFunction('__notifyLoopStarted', () => loopStarted.resolve())
      const loopEvalPromise = tools.callTool({
        scopeId: scope.scopeId,
        grantGen: 1,
        name: 'browser_evaluate',
        args: {
          function: '() => { window.__notifyLoopStarted(); const end = Date.now() + 30000; while (Date.now() < end) {} }',
        },
        signal: new AbortController().signal,
      })
      loopEvalPromise.catch(() => undefined)
      await loopStarted.promise

      const revokeResult = await controller.revokeScope({
        scopeId: scope.scopeId,
        grantGen: 1,
        closeWindows: true,
      })
      expect(revokeResult).toEqual({ ok: true })
      await expect(loopEvalPromise).rejects.toMatchObject({ code: 'scope_grant_revoked', status: 403 })

      // 4. browser_wait_for long sleep is also aborted promptly on revokeScope.
      const scope2 = await controller.activateScope({
        scopeId: 'worker-wait',
        ownerId: 'worker-wait',
        label: 'Worker Wait',
        grantGen: 1,
      })
      await controller.ensureWorkerWindow(scope2)
      const waitPromise = tools.callTool({
        scopeId: scope2.scopeId,
        grantGen: 1,
        name: 'browser_wait_for',
        args: { time: 30 },
        signal: new AbortController().signal,
      })
      waitPromise.catch(() => undefined)
      await waitUntil(() => scope2.inFlightOps === 1, 'wait_for in-flight admission')
      const revokeWait = await controller.revokeScope({
        scopeId: scope2.scopeId,
        grantGen: 1,
        closeWindows: true,
      })
      expect(revokeWait).toEqual({ ok: true })
      await expect(waitPromise).rejects.toMatchObject({ code: 'scope_grant_revoked', status: 403 })
    })
  }, 30_000)
})

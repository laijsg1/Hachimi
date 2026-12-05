import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopFileHandoff } from '../../../apps/server/src/desktop-daemon/file-handoff.ts'
import { detectLocalBrowserExecutable, LocalBrowserManager } from '../../../apps/server/src/desktop-daemon/local-browser.ts'
import { DesktopScopeController } from '../../../apps/server/src/desktop-daemon/scope-controller.ts'
import { DesktopScreencastHub } from '../../../apps/server/src/desktop-daemon/screencast.ts'
import { DesktopToolsAdapter } from '../../../apps/server/src/desktop-daemon/tools-adapter.ts'

describe('real Pipe local managed browser scenarios', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  }, 30_000)

  it('runs real Pipe LocalBrowserManager with lazyStart, stealth UA, dynamic port block, Screencast frames & IME/select input', async () => {
    let executablePath: string
    try {
      executablePath = detectLocalBrowserExecutable().executablePath
    } catch {
      return
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-pipe-real-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const profileDir = path.join(dir, 'browser-profile')
    const manager = new LocalBrowserManager({ profileDir, executablePath })
    const controller = new DesktopScopeController({
      localBrowser: manager,
      lazyStart: true,
      files: new DesktopFileHandoff({ stateDir: dir, humanDownloadsDir: path.join(dir, 'Downloads') }),
    })
    const screencast = new DesktopScreencastHub(controller)
    cleanups.push(async () => {
      screencast.close()
      await controller.close()
    })

    await controller.start()
    expect(controller.getBrowserMode()).toBe('headless')
    expect(controller.getStatus()).toMatchObject({ browserEpoch: 0, cdpConnected: false })
    expect(manager.getContext()).toBeNull()

    const [scope] = await Promise.all([
      controller.activateScope({ scopeId: 'pipe-worker', label: 'Pipe', ownerId: 'pipe-worker', grantGen: 1 }),
      controller.ensureBrowserReady(),
    ])
    expect(scope.scopeId).toBe('pipe-worker')
    expect(controller.getStatus()).toMatchObject({ browserEpoch: 1, cdpConnected: true, daemonFence: 'open' })
    expect(controller.isDownloadStagingReady()).toBe(true)

    const tools = new DesktopToolsAdapter(controller)
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end([
        '<!doctype html><html><head><title>Pipe Ok</title></head><body>',
        '<div id="ua"></div>',
        '<input id="inp" style="position:fixed;left:20px;top:20px;width:240px;height:36px" />',
        '<select id="sel" style="position:fixed;left:20px;top:80px;width:200px;height:36px">',
        '<option value="a">Alpha</option><option value="b">Beta</option>',
        '</select>',
        '<script>document.getElementById("ua").textContent = navigator.userAgent</script>',
        '</body></html>',
      ].join(''))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    cleanups.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('missing port')

    const navRes = await tools.callTool({
      scopeId: 'pipe-worker',
      grantGen: 1,
      name: 'browser_navigate',
      args: { url: `http://127.0.0.1:${addr.port}/` },
      signal: AbortSignal.timeout(15_000),
    })
    const navText = (navRes.content[0] as { text: string }).text
    expect(navText).toContain('Pipe Ok')
    expect(navText).not.toContain('HeadlessChrome')

    // Verify Screencast produces a real JPEG frame and meta on subscribe.
    let frameBytes = 0
    const unsubscribe = await screencast.subscribe(
      { scopeId: 'pipe-worker', maxWidth: 1280, maxHeight: 800, quality: 75 },
      (ev) => {
        if (ev.type === 'frame' && ev.data.length > 100) {
          frameBytes = ev.data.length
        }
      },
    )
    cleanups.push(() => unsubscribe())
    await vi.waitFor(() => {
      expect(frameBytes).toBeGreaterThan(100)
    }, { timeout: 8_000 })

    // Verify Scope-level human fence + real Chinese insert_text + select_inspect / select_set!
    const status = await controller.controlReconcile({ controllerEpoch: 1 })
    const fenced = await controller.controlFence({
      controllerEpoch: 1,
      controlSeq: status.controlSeq + 1,
      browserEpoch: status.browserEpoch,
      leaseId: 1,
      targetScopeId: 'pipe-worker',
    })
    expect(fenced.boundTargetId).toBeTruthy()
    const targetId = fenced.boundTargetId!

    await screencast.dispatchHumanInput({
      leaseId: 1,
      scopeId: 'pipe-worker',
      targetId,
      browserEpoch: status.browserEpoch,
      action: { kind: 'mouse', type: 'mousePressed', x: 60, y: 36, button: 'left', clickCount: 1 },
    })
    await screencast.dispatchHumanInput({
      leaseId: 1,
      scopeId: 'pipe-worker',
      targetId,
      browserEpoch: status.browserEpoch,
      action: { kind: 'mouse', type: 'mouseReleased', x: 60, y: 36, button: 'left', clickCount: 1 },
    })
    await screencast.dispatchHumanInput({
      leaseId: 1,
      scopeId: 'pipe-worker',
      targetId,
      browserEpoch: status.browserEpoch,
      action: { kind: 'insert_text', text: '你好内置浏览器' },
    })
    const inspected = await screencast.dispatchHumanInput({
      leaseId: 1,
      scopeId: 'pipe-worker',
      targetId,
      browserEpoch: status.browserEpoch,
      action: { kind: 'select_inspect', x: 60, y: 96 },
    })
    expect((inspected as { options?: Array<{ value: string }> } | undefined)?.options?.map((o) => o.value)).toEqual(['a', 'b'])

    await screencast.dispatchHumanInput({
      leaseId: 1,
      scopeId: 'pipe-worker',
      targetId,
      browserEpoch: status.browserEpoch,
      action: { kind: 'select_set', x: 60, y: 96, values: ['b'] },
    })

    await controller.controlUnfence({
      controllerEpoch: 1,
      controlSeq: status.controlSeq + 2,
      browserEpoch: status.browserEpoch,
      leaseId: 1,
    })

    const evalRes = await tools.callTool({
      scopeId: 'pipe-worker',
      grantGen: 1,
      name: 'browser_evaluate',
      args: { function: '() => ({ inp: document.getElementById("inp").value, sel: document.getElementById("sel").value })' },
      signal: AbortSignal.timeout(5_000),
    })
    const evalText = (evalRes.content[0] as { text: string }).text
    expect(evalText).toContain('你好内置浏览器')
    expect(evalText).toContain('"sel":"b"')

    // Dynamically block that port and verify browser_navigate rejects with 403 forbidden_local_port.
    controller.setSecurityPolicy({ deniedPorts: [addr.port] })
    await expect(tools.callTool({
      scopeId: 'pipe-worker',
      grantGen: 1,
      name: 'browser_navigate',
      args: { url: `http://127.0.0.1:${addr.port}/` },
      signal: AbortSignal.timeout(5_000),
    })).rejects.toMatchObject({ code: 'forbidden_local_port', status: 403 })
  }, 45_000)
})

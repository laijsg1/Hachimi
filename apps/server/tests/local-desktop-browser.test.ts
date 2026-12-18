import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer, IncomingMessage, ServerResponse } from 'node:http'
import { createConnection, Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { desktopDaemonEnvironment, launchDesktopDaemonProcess } from '../src/acp/process-launcher.ts'
import { DesktopFileHandoff } from '../src/desktop-daemon/file-handoff.ts'
import { createDesktopDaemonServer } from '../src/desktop-daemon/http-server.ts'
import { chromium } from 'playwright-core'
import {
  applyStealthToPage, buildLocalBrowserArgs, cleanupStaleSingletonLock, detectLocalBrowserExecutable,
  inspectSingletonLock, isOfficialGoogleChrome, linuxBrowserCandidates, LocalBrowserManager, macOsBrowserCandidates,
} from '../src/desktop-daemon/local-browser.ts'
import {
  assertAllowedWorkerUrl, DesktopDaemonError, DesktopScopeController, isAllowedWorkerUrl,
} from '../src/desktop-daemon/scope-controller.ts'
import { DesktopToolsAdapter } from '../src/desktop-daemon/tools-adapter.ts'
import { isAllowedLocalOrigin } from '../src/http/origin-guard.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { attachWebSocket } from '../src/http/websocket.ts'
import { createAuth } from '../src/services/auth.ts'
import { builtinDesktopTools, discoverDesktopTools } from '../src/services/broker-desktop-manifest.ts'
import { createDesktopControlClient, type DesktopControlEvent } from '../src/services/desktop-control-client.ts'
import { parseDesktopTransportTarget, requestDesktopHttp } from '../src/services/desktop-http-transport.ts'
import { createDesktopMcpBridge } from '../src/services/desktop-mcp-bridge.ts'
import { createGateway, type Gateway } from '../src/services/gateway.ts'
import { createLocalDesktopDaemon, resolveLocalDesktopSocketPath } from '../src/services/local-desktop-daemon.ts'
import { createIsolation } from '../../../tools/hachimi-ctl/src/isolated-process.ts'

describe('Phase 2: builtin local browser security, UDS transport, Pipe browser & gateway wiring', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('listens on UDS with 0600 permissions and communicates over unix:// for MCP, control, and SSE', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-uds-test-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const socketDir = path.join(dir, 'daemon-state')
    const socketPath = path.join(socketDir, 'daemon.sock')
    const endpoint = `unix://${socketPath}`

    expect(parseDesktopTransportTarget(endpoint)).toMatchObject({ kind: 'unix', socketPath })
    expect(parseDesktopTransportTarget('unix:///Users/example/Library/Application Support/Hachimi/data/desktop-daemon/daemon.sock'))
      .toMatchObject({ kind: 'unix', socketPath: '/Users/example/Library/Application Support/Hachimi/data/desktop-daemon/daemon.sock' })
    for (const bad of [
      'unix://relative/daemon.sock',
      'unix:///tmp/../evil.sock',
      'unix:///tmp/bad\n.sock',
      'unix:///tmp/bad\0.sock',
      'unix:///tmp/dir/',
      'unix:///',
    ]) {
      expect(() => parseDesktopTransportTarget(bad)).toThrow()
    }

    const controller = new DesktopScopeController({
      cdpEndpoint: 'http://127.0.0.1:9',
      files: new DesktopFileHandoff({ stateDir: socketDir }),
    })
    const daemon = createDesktopDaemonServer({ controller })
    await daemon.listenUnix(socketPath)
    cleanups.push(async () => {
      await daemon.close()
      await controller.close()
    })

    const dirStat = await fs.stat(socketDir)
    const sockStat = await fs.stat(socketPath)
    expect(dirStat.mode & 0o777).toBe(0o700)
    expect(sockStat.mode & 0o777).toBe(0o600)

    const control = createDesktopControlClient(endpoint)
    const bridge = createDesktopMcpBridge(endpoint)
    const status = await control.getStatus()
    expect(status.browserEpoch).toBe(0)
    expect(status.browserMode).toBe('external')

    // Verify dynamic security policy push over UDS.
    await expect(control.setSecurityPolicy({ deniedPorts: [8787, 18788], deniedHosts: ['192.168.1.50'] })).resolves.toEqual({ ok: true })
    expect(controller.getSecurityPolicy()?.deniedPorts.has(8787)).toBe(true)
    expect(controller.getSecurityPolicy()?.deniedHosts?.has('192.168.1.50')).toBe(true)

    // Verify SSE event stream over UDS.
    const sseAbort = new AbortController()
    cleanups.push(() => sseAbort.abort())
    const received: DesktopControlEvent[] = []
    const stopSse = control.subscribeEvents(sseAbort.signal, (ev) => received.push(ev))
    cleanups.push(stopSse)
    await expect.poll(() => received.some((e) => e.type === 'status'), { timeout: 5_000 }).toBe(true)

    await control.activateScope({ scopeId: 'uds-scope', label: 'UDS Scope', ownerId: 'uds-scope', grantGen: 1 })
    await expect.poll(() => received.some((e) => e.type === 'views_changed'), { timeout: 5_000 }).toBe(true)

    // Verify MCP session initialize, tools/list, and close over UDS.
    const session = await bridge.openSession(AbortSignal.timeout(5_000), { scopeId: 'uds-scope', grantGen: 1 })
    const listed = (await session.listTools(AbortSignal.timeout(5_000))) as { tools: Array<{ name: string }> }
    expect(listed.tools).toHaveLength(20)
    expect(listed.tools.some((t) => t.name === 'browser_navigate')).toBe(true)
    await session.close()
  })

  it('dynamically blocks denied local ports across loopback and LAN hosts while allowing ordinary dev ports', () => {
    const policy = {
      deniedPorts: new Set([8787, 18788, 80, 443]),
      deniedHosts: new Set(['192.168.1.42']),
    }

    // Blocked targets
    for (const blocked of [
      'http://localhost:8787/api/sessions',
      'http://127.0.0.1:8787/',
      'http://127.0.0.5:18788/mcp',
      'http://[::1]:8787/health',
      'http://0.0.0.0:8787/',
      'http://[::]:8787/',
      'http://foo.localhost:8787/',
      'http://192.168.1.42:8787/api',
      'http://localhost/default-80',
      'https://127.0.0.1/default-443',
    ]) {
      expect(isAllowedWorkerUrl(blocked, policy), blocked).toBe(false)
      expect(() => assertAllowedWorkerUrl(blocked, policy)).toThrowError(DesktopDaemonError)
      try {
        assertAllowedWorkerUrl(blocked, policy)
      } catch (err) {
        expect(err).toMatchObject({ code: 'forbidden_local_port', status: 403 })
      }
    }

    // Allowed targets (including local dev servers on non-denied ports and public hosts on 8787)
    for (const allowed of [
      'http://localhost:3000/',
      'http://127.0.0.1:5173/app',
      'http://[::1]:4000/',
      'http://foo.localhost:3000/',
      'http://192.168.1.42:3000/',
      'https://example.com:8787/',
      'https://example.com/',
      'about:blank',
    ]) {
      expect(isAllowedWorkerUrl(allowed, policy), allowed).toBe(true)
      expect(() => assertAllowedWorkerUrl(allowed, policy)).not.toThrow()
    }

    // Omitting policy keeps original behavior intact.
    expect(isAllowedWorkerUrl('http://127.0.0.1:8787/')).toBe(true)
    expect(isAllowedWorkerUrl('file:///etc/passwd', policy)).toBe(false)
  })

  it('excludes Arc in binary probe, attaches --use-mock-keychain for non-Google Chrome, cleans dead SingletonLock, and strips HeadlessChrome UA', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-local-browser-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

    expect(macOsBrowserCandidates).toEqual([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ])
    expect(linuxBrowserCandidates[0]).toBe('/opt/google/chrome/chrome')
    expect(linuxBrowserCandidates).toEqual([
      '/opt/google/chrome/chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    ])
    for (const chromePath of ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']) {
      expect(isOfficialGoogleChrome(chromePath)).toBe(true)
    }
    expect(isOfficialGoogleChrome('/usr/bin/chromium')).toBe(false)

    // Linux probe prefers the direct ELF binary /opt/google/chrome/chrome over the /usr/bin/google-chrome shell wrapper.
    const linuxChromePick = detectLocalBrowserExecutable(
      undefined,
      (p) => p === '/opt/google/chrome/chrome' || p === '/usr/bin/google-chrome',
      () => '/tmp/pw-chromium',
      'linux',
    )
    expect(linuxChromePick).toEqual({
      executablePath: '/opt/google/chrome/chrome',
      isGoogleChrome: true,
    })

    // Explicit Arc path rejected.
    expect(() => detectLocalBrowserExecutable('/Applications/Arc.app/Contents/MacOS/Arc', () => true)).toThrow(/Unsupported/u)

    // Probe order picks Edge when Google Chrome absent, and marks isGoogleChrome = false.
    const edgePick = detectLocalBrowserExecutable(
      undefined,
      (p) => p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' || p === '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      () => '/tmp/pw-chromium',
    )
    expect(edgePick).toEqual({
      executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      isGoogleChrome: false,
    })

    // Falls back to Playwright chromium only when file exists.
    const pwPick = detectLocalBrowserExecutable(undefined, (p) => p === '/tmp/pw-chromium', () => '/tmp/pw-chromium')
    expect(pwPick).toEqual({ executablePath: '/tmp/pw-chromium', isGoogleChrome: false })

    // Args check.
    const chromeHeadless = buildLocalBrowserArgs(true)
    expect(chromeHeadless).toContain('--headless=new')
    expect(chromeHeadless).toContain('--mute-audio')
    expect(chromeHeadless).not.toContain('--use-mock-keychain')

    const edgeHeadless = buildLocalBrowserArgs(false)
    expect(edgeHeadless).toContain('--headless=new')
    expect(edgeHeadless).toContain('--use-mock-keychain')

    // Dead SingletonLock cleanup (ESRCH) removes Lock/Socket/Cookie; live PID preserves them.
    const profileDir = path.join(dir, 'profile')
    await fs.mkdir(profileDir, { recursive: true })
    await fs.symlink('macbook.local-999999', path.join(profileDir, 'SingletonLock'))
    await fs.writeFile(path.join(profileDir, 'SingletonSocket'), 'sock')
    await fs.writeFile(path.join(profileDir, 'SingletonCookie'), 'cookie')

    const liveResult = await cleanupStaleSingletonLock(profileDir, () => true)
    expect(liveResult.cleaned).toBe(false)

    const deadResult = await cleanupStaleSingletonLock(profileDir, () => false)
    expect(deadResult).toEqual({ cleaned: true, pid: 999999 })
    await expect(fs.lstat(path.join(profileDir, 'SingletonLock'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.lstat(path.join(profileDir, 'SingletonSocket'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.lstat(path.join(profileDir, 'SingletonCookie'))).rejects.toMatchObject({ code: 'ENOENT' })

    // applyStealthToPage removes HeadlessChrome from UA and populates userAgentMetadata.
    const sent: Array<{ method: string; params: Record<string, unknown> }> = []
    await applyStealthToPage(
      {
        async send(method: string, params?: Record<string, unknown>) {
          sent.push({ method, params: params ?? {} })
          return {}
        },
      } as never,
      {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/135.0.7049.42 Safari/537.36',
        product: 'Chrome/135.0.7049.42',
      },
    )
    expect(sent).toHaveLength(1)
    expect(sent[0]!.method).toBe('Emulation.setUserAgentOverride')
    expect(sent[0]!.params.userAgent).not.toContain('HeadlessChrome')
    expect(sent[0]!.params.userAgent).toContain('Chrome/135.0.7049.42')
    expect(sent[0]!.params.userAgentMetadata).toMatchObject({
      fullVersion: '135.0.7049.42',
      mobile: false,
    })
  })

  it('launches desktop-daemon with strict minimal environment allowlist (no gateway/vault/NODE_OPTIONS secrets)', async () => {
    const env = desktopDaemonEnvironment(
      { isolated: false },
      {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/example',
        LANG: 'en_US.UTF-8',
        TMPDIR: '/tmp',
        HACHIMI_AUTH_TOKEN: 'secret-gateway-token',
        HACHIMI_VAULT_OPS_TOKEN: 'secret-vault-ops-token',
        HACHIMI_VAULT_KEYS_PATH: '/etc/hachimi/vault.keys.json',
        NODE_OPTIONS: '--inspect=9229',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
      },
    )
    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/Users/example')
    expect(env.LANG).toBe('en_US.UTF-8')
    expect(env.TMPDIR).toBe('/tmp')
    expect(env.HACHIMI_AUTH_TOKEN).toBeUndefined()
    expect(env.HACHIMI_VAULT_OPS_TOKEN).toBeUndefined()
    expect(env.HACHIMI_VAULT_KEYS_PATH).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-daemon-proc-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const socketPath = path.join(dir, 'daemon.sock')
    const stateDir = path.join(dir, 'state')
    const proc = launchDesktopDaemonProcess({ socketPath, stateDir, lazy: true, isolated: true })
    cleanups.push(async () => {
      await proc.stop(1_000)
    })

    const control = createDesktopControlClient(`unix://${socketPath}`)
    await expect.poll(async () => {
      try {
        const st = await control.getStatus()
        return st.cdpState
      } catch {
        return null
      }
    }, { timeout: 10_000 }).toBe('connecting')
    expect(await control.getStatus()).toMatchObject({ browserMode: 'headless', browserEpoch: 0 })
    await proc.stop(2_000)
  })

  it('provides builtinDesktopTools (20 browser_* + 3 vault + 1 takeover) without spawning daemon or Chrome until tool execution', async () => {
    const tools = builtinDesktopTools()
    expect(tools).toHaveLength(24)
    expect(tools.filter((t) => t.name.startsWith('browser_') && !t.name.startsWith('browser_fill_vault_') && t.name !== 'browser_request_human_takeover')).toHaveLength(20)
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining([
      'browser_navigate', 'browser_snapshot', 'list_vault_logins', 'browser_fill_vault_login', 'browser_fill_vault_totp', 'browser_request_human_takeover',
    ]))

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-lazy-daemon-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const localDaemon = createLocalDesktopDaemon({
      socketPath: path.join(dir, 'desktop-daemon', 'daemon.sock'),
      stateDir: path.join(dir, 'desktop-daemon'),
      isolated: true,
      initialDeniedPorts: [8787],
      initialDeniedHosts: ['192.168.1.99'],
    })
    cleanups.push(() => localDaemon.close())

    const discovered = await discoverDesktopTools(localDaemon.bridge, AbortSignal.timeout(1_000))
    expect(discovered).toHaveLength(24)
    expect(localDaemon.isRunning()).toBe(false)

    await localDaemon.control.getStatus(AbortSignal.timeout(10_000))
    expect(localDaemon.isRunning()).toBe(true)
    await localDaemon.updateDeniedPorts([8787, 9999], ['192.168.1.99'])
    expect(localDaemon.getDeniedPorts().has(9999)).toBe(true)
    await localDaemon.close()
    expect(localDaemon.isRunning()).toBe(false)
  })

  it('adds desktop-daemon to protectedPaths, omits bare desktopExecutor in localDesktop mode, and syncs bindPort', async () => {
    const isolation = await createIsolation()
    cleanups.push(() => isolation.cleanup())
    const gateway = await createGateway({
      path: isolation.database,
      token: 'test-token',
      launch: { executable: isolation.executable, args: ['acp'], cwd: isolation.workspace, fakeAgy: {
        scenarioPath: path.join(isolation.root, 's.json'),
        dumpPath: path.join(isolation.root, 'd.json'),
        gateDir: isolation.gateDir,
      } },
      localMode: true,
      localDesktop: true,
      isolated: true,
      agyAuth: { direct: true },
    })
    cleanups.push(() => gateway.close())

    expect(gateway.localMode).toBe(true)
    expect(gateway.hasDesktopExecutor).toBe(false)
    expect(gateway.localDesktop).toBeDefined()
    expect(gateway.localDesktop?.daemon.isRunning()).toBe(false)
    expect(gateway.protectedPaths).toContain(gateway.localDesktop?.stateDir)
  })

  it('supports macOS Application Support paths with spaces and falls back cleanly when socket path exceeds sun_path limit', async () => {
    const baseDir = await fs.mkdtemp(path.join('/tmp', 'hachimi-as-'))
    cleanups.push(() => fs.rm(baseDir, { recursive: true, force: true }))
    const spacedStateDir = path.join(baseDir, 'Application Support', 'Hachimi', 'desktop-daemon')
    const spacedSocketPath = resolveLocalDesktopSocketPath(spacedStateDir)
    expect(spacedSocketPath).toBe(path.join(spacedStateDir, 'daemon.sock'))
    expect(spacedSocketPath).toContain(' ')

    const localDaemon = createLocalDesktopDaemon({
      socketPath: spacedSocketPath,
      stateDir: spacedStateDir,
      isolated: true,
    })
    cleanups.push(() => localDaemon.close())

    await localDaemon.ensureStarted(AbortSignal.timeout(10_000))
    expect(localDaemon.isRunning()).toBe(true)
    const status = await localDaemon.control.getStatus(AbortSignal.timeout(5_000))
    expect(status.cdpState).toBe('connecting')
    await localDaemon.close()

    const longStateDir = path.join(baseDir, 'Application Support', 'very-long-username-directory-segment'.repeat(3), 'desktop-daemon')
    const fallbackSocket = resolveLocalDesktopSocketPath(longStateDir, '/tmp')
    expect(Buffer.byteLength(fallbackSocket, 'utf8')).toBeLessThanOrEqual(96)
    expect(fallbackSocket).not.toBe(path.join(longStateDir, 'daemon.sock'))

    const isolation = await createIsolation()
    cleanups.push(() => isolation.cleanup())
    const longDataDir = path.join(isolation.root, 'Application Support', 'long-dir-segment'.repeat(5))
    await fs.mkdir(longDataDir, { recursive: true })
    const gateway = await createGateway({
      path: path.join(longDataDir, 'hachimi.sqlite'),
      dataDir: longDataDir,
      token: 'test-token-long',
      launch: { executable: isolation.executable, args: ['acp'], cwd: isolation.workspace, fakeAgy: {
        scenarioPath: path.join(isolation.root, 's2.json'),
        dumpPath: path.join(isolation.root, 'd2.json'),
        gateDir: isolation.gateDir,
      } },
      localMode: true,
      localDesktop: true,
      isolated: true,
      agyAuth: { direct: true },
    })
    cleanups.push(() => gateway.close())
    expect(gateway.localDesktop).toBeDefined()
    expect(Buffer.byteLength(gateway.localDesktop!.socketPath, 'utf8')).toBeLessThanOrEqual(96)
    expect(gateway.protectedPaths).toContain(gateway.localDesktop!.stateDir)
    expect(gateway.protectedPaths).toContain(path.dirname(gateway.localDesktop!.socketPath))
    expect(gateway.desktop).toBeDefined()

    gateway.bindPort(43210)
    expect(gateway.localDesktop?.daemon.getDeniedPorts().has(43210)).toBe(true)
    await gateway.close()
  })

  it('rejects untrusted cross-site Origin in localMode REST and WebSocket while allowing Tauri, Capacitor, loopback, null, and same-Host', async () => {
    expect(isAllowedLocalOrigin(undefined, '127.0.0.1:8787')).toBe(true)
    expect(isAllowedLocalOrigin('null', '127.0.0.1:8787')).toBe(true)
    expect(isAllowedLocalOrigin('tauri://localhost', '127.0.0.1:8787')).toBe(true)
    expect(isAllowedLocalOrigin('http://tauri.localhost', '127.0.0.1:8787')).toBe(true)
    expect(isAllowedLocalOrigin('https://tauri.localhost', '127.0.0.1:8787')).toBe(true)
    expect(isAllowedLocalOrigin('capacitor://localhost', '127.0.0.1:8787')).toBe(true)
    expect(isAllowedLocalOrigin('http://127.0.0.1:5173', '127.0.0.1:8787')).toBe(true)
    expect(isAllowedLocalOrigin('http://localhost:3000', '127.0.0.1:8787')).toBe(true)
    expect(isAllowedLocalOrigin('http://192.168.1.50:8787', '192.168.1.50:8787')).toBe(true)
    expect(isAllowedLocalOrigin('https://mac.tailnet.ts.net', 'mac.tailnet.ts.net')).toBe(true)
    expect(isAllowedLocalOrigin('https://evil.example', '127.0.0.1:8787')).toBe(false)
    expect(isAllowedLocalOrigin('http://evil.localhost.attacker.com', '127.0.0.1:8787')).toBe(false)
    expect(isAllowedLocalOrigin('not-a-url', '127.0.0.1:8787')).toBe(false)

    const auth = createAuth('owner')
    const handler = createRestHandler({ auth, localMode: true } as unknown as Gateway)
    const callRest = async (origin: string | undefined, host = '127.0.0.1:8787') => {
      const req = new IncomingMessage(new Socket())
      req.url = '/health'
      req.method = 'GET'
      req.headers = { host, ...(origin !== undefined ? { origin } : {}) }
      req.push(null)
      const res = new ServerResponse(req)
      const done = Promise.withResolvers<void>()
      vi.spyOn(res, 'end').mockImplementation(() => {
        done.resolve()
        return res
      })
      handler(req, res)
      await done.promise
      return res.statusCode
    }

    expect(await callRest('https://evil.example')).toBe(403)
    expect(await callRest('tauri://localhost')).toBe(200)
    expect(await callRest('http://localhost:5173')).toBe(200)
    expect(await callRest('http://192.168.1.50:8787', '192.168.1.50:8787')).toBe(200)
    expect(await callRest('null')).toBe(200)
    expect(await callRest(undefined)).toBe(200)

    // Verify WebSocket upgrade rejects cross-site Origin with 403 in localMode.
    const server = createServer()
    const stopWs = attachWebSocket(server, { auth, localMode: true } as unknown as Gateway)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    cleanups.push(async () => {
      stopWs()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('missing port')

    const statusLine = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: '127.0.0.1', port: addr.port }, () => {
        sock.write(
          `GET /ws?ticket=bad&appState=active HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${addr.port}\r\n`
          + `Origin: https://evil.example\r\n`
          + `Upgrade: websocket\r\n`
          + `Connection: Upgrade\r\n`
          + `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`
          + `Sec-WebSocket-Version: 13\r\n\r\n`,
        )
      })
      let buf = ''
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        if (buf.includes('\r\n')) {
          sock.destroy()
          resolve(buf.split('\r\n', 1)[0] ?? '')
        }
      })
      sock.on('error', reject)
    })
    expect(statusLine).toContain('403 Forbidden')
  })

  it('marks downloadStagingReady=false on failure, always uses headless mode, and supports requestDesktopHttp over TCP & UDS', async () => {
    // 1. Verify requestDesktopHttp over TCP directly.
    const tcpServer = createServer((req, res) => {
      if (req.url === '/sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('event: ping\ndata: {"ok":true}\n\n')
        return
      }
      res.writeHead(204)
      res.end()
    })
    tcpServer.listen(0, '127.0.0.1')
    await once(tcpServer, 'listening')
    cleanups.push(async () => {
      tcpServer.closeAllConnections()
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()))
    })
    const tcpAddr = tcpServer.address()
    if (!tcpAddr || typeof tcpAddr === 'string') throw new Error('missing port')
    const tcpTarget = parseDesktopTransportTarget(`http://127.0.0.1:${tcpAddr.port}/mcp`)
    const noContentRes = await requestDesktopHttp(tcpTarget, '/empty')
    expect(noContentRes.status).toBe(204)
    expect(noContentRes.body).toBeNull()
    const sseRes = await requestDesktopHttp(tcpTarget, '/sse')
    expect(sseRes.status).toBe(200)
    expect(await sseRes.text()).toContain('data: {"ok":true}')

    // 2. Verify headless-only LocalBrowserManager + downloadStagingReady=false when Browser.setDownloadBehavior rejects.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-headless-only-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

    let launchCounter = 0
    const cancelDownloadCalls: string[] = []

    const makeFakeContext = () => {
      const targetId = `target-${++launchCounter}`
      const cdp = Object.assign(new EventEmitter(), {
        send: vi.fn(async (method: string) => {
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId } }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: `frame-${targetId}`, loaderId: 'l1', url: 'about:blank' } } }
          return {}
        }),
        detach: vi.fn(async () => undefined),
      })
      const page = Object.assign(new EventEmitter(), {
        isClosed: () => false,
        url: () => 'about:blank',
        goto: vi.fn(async () => null),
        title: vi.fn(async () => 'Mock Page'),
        close: vi.fn(async () => undefined),
        route: vi.fn(async () => undefined),
      })
      const browserCdp = Object.assign(new EventEmitter(), {
        send: vi.fn(async (method: string, params?: { guid?: string }) => {
          if (method === 'Browser.setDownloadBehavior') throw new Error('unsupported')
          if (method === 'Browser.cancelDownload' && params?.guid) cancelDownloadCalls.push(params.guid)
          if (method === 'Browser.getWindowForTarget') return { windowId: 100 }
          if (method === 'Target.createTarget') return { targetId }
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
        pages: () => [page],
        newCDPSession: async () => cdp,
        newPage: async () => page,
        close: vi.fn(async () => undefined),
      })
      return { context, browserCdp, instanceId: `inst-${launchCounter}` }
    }

    const currentSession = makeFakeContext()
    const fakeManager = {
      profileDir: path.join(dir, 'profile'),
      getMode: () => 'headless' as const,
      getContext: () => currentSession.context,
      launch: vi.fn(async () => ({
        context: currentSession.context as never,
        instanceId: currentSession.instanceId,
        browserVersion: { userAgent: 'Mozilla/5.0 Chrome/135.0.0.0', product: 'Chrome/135.0.0.0' },
        executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        isGoogleChrome: true,
      })),
      close: vi.fn(async () => undefined),
    } as unknown as LocalBrowserManager

    const controller = new DesktopScopeController({
      localBrowser: fakeManager,
      lazyStart: true,
      files: new DesktopFileHandoff({ stateDir: dir, humanDownloadsDir: path.join(dir, 'Downloads') }),
    })
    cleanups.push(() => controller.close())
    await controller.start()

    expect(controller.getStatus().browserEpoch).toBe(0)
    const reconcile = controller.controlReconcile({ controllerEpoch: 1 })
    const concurrent = controller.ensureBrowserReady()
    await Promise.all([reconcile, concurrent])
    expect(fakeManager.launch).toHaveBeenCalledTimes(1)
    expect(controller.getBrowserMode()).toBe('headless')
    expect(controller.getStatus().browserEpoch).toBe(1)
    expect(controller.isDownloadStagingReady()).toBe(false)

    // Uncontrolled download must be canceled when downloadStagingReady === false.
    currentSession.browserCdp.emit('Browser.downloadWillBegin', {
      guid: 'dl-uncontrolled',
      frameId: 'frame-target-1',
      url: 'https://example.com/file.bin',
      suggestedFilename: 'file.bin',
    })
    expect(cancelDownloadCalls).toEqual(['dl-uncontrolled'])
    expect(controller.getStatus()).toMatchObject({ cdpState: 'connected', browserMode: 'headless' })
  })

  it('distinguishes absent/live/stale/unknown SingletonLock states, retries once on stale lock, preserves live locks, and sanitizes launch errors', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-lock-race-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

    const profileAbsent = path.join(dir, 'absent')
    await fs.mkdir(profileAbsent, { recursive: true })
    await expect(inspectSingletonLock(profileAbsent)).resolves.toEqual({ status: 'absent' })

    // Non-symlink SingletonLock is classified as unknown and never forcefully deleted.
    const profileUnknown = path.join(dir, 'unknown')
    await fs.mkdir(profileUnknown, { recursive: true })
    await fs.writeFile(path.join(profileUnknown, 'SingletonLock'), 'regular-file')
    await expect(inspectSingletonLock(profileUnknown)).resolves.toEqual({ status: 'unknown' })
    expect(await fs.lstat(path.join(profileUnknown, 'SingletonLock'))).toBeDefined()

    // Live PID lock is preserved and throws browser_profile_locked without raw Playwright stack.
    const profileLive = path.join(dir, 'live')
    await fs.mkdir(profileLive, { recursive: true })
    await fs.symlink('macbook.local-424242', path.join(profileLive, 'SingletonLock'))
    await expect(inspectSingletonLock(profileLive, () => true)).resolves.toEqual({ status: 'live_pid', pid: 424242 })

    const fakeExec = path.join(dir, 'fake-chrome')
    await fs.writeFile(fakeExec, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    const rawPlaywrightLockError = new Error(
      'browserType.launchPersistentContext: Target page, context or browser has been closed\n'
      + 'Browser logs:\n<launching> /Applications/Google Chrome.app --disable-features=Translate,AcceptCHFrame\n'
      + 'ERROR:process_singleton_posix.cc(353)] Failed to create SingletonLock: File exists',
    )
    const launchSpy = vi.spyOn(chromium, 'launchPersistentContext')
    cleanups.push(() => launchSpy.mockRestore())

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    cleanups.push(() => stderrSpy.mockRestore())

    launchSpy.mockRejectedValueOnce(rawPlaywrightLockError)
    const liveManager = new LocalBrowserManager({ profileDir: profileLive, executablePath: fakeExec, isPidAlive: () => true })
    cleanups.push(() => liveManager.close())
    await expect(liveManager.launch()).rejects.toMatchObject({
      code: 'browser_profile_locked',
      status: 503,
      message: expect.not.stringContaining('--disable-features'),
    })
    expect(launchSpy).toHaveBeenCalledTimes(1)
    expect(await fs.lstat(path.join(profileLive, 'SingletonLock'))).toBeDefined()

    // Stale lock clearing after initial ProcessSingleton error triggers a single successful retry.
    const profileStale = path.join(dir, 'stale')
    await fs.mkdir(profileStale, { recursive: true })
    await fs.symlink('macbook.local-515151', path.join(profileStale, 'SingletonLock'))
    let pidChecks = 0

    const mockContext = Object.assign(new EventEmitter(), {
      browser: () => null,
      pages: () => [],
      close: vi.fn(async () => {
        await fs.rm(path.join(profileStale, 'SingletonLock'), { force: true })
      }),
    })
    launchSpy.mockReset()
    launchSpy
      .mockRejectedValueOnce(rawPlaywrightLockError)
      .mockResolvedValueOnce(mockContext as never)

    const retryManager = new LocalBrowserManager({
      profileDir: profileStale,
      executablePath: fakeExec,
      isPidAlive: () => {
        pidChecks += 1
        return pidChecks <= 1
      },
    })
    cleanups.push(() => retryManager.close())
    const launched = await retryManager.launch()
    expect(launched.context).toBe(mockContext)
    expect(launchSpy).toHaveBeenCalledTimes(2)

    // Close waits for lock release, and generic launch failures sanitize raw Playwright stacks.
    await retryManager.close()
    expect(mockContext.close).toHaveBeenCalledTimes(1)

    const profileFail = path.join(dir, 'fail')
    await fs.mkdir(profileFail, { recursive: true })
    const failManager = new LocalBrowserManager({ profileDir: profileFail, executablePath: fakeExec })
    cleanups.push(() => failManager.close())
    launchSpy.mockReset()
    launchSpy.mockRejectedValueOnce(new Error(
      'browserType.launchPersistentContext: Executable crashed\n<launching> /Applications/Chrome --disable-features=FooBar\nCall log:\n  - launched',
    ))
    await expect(failManager.launch()).rejects.toMatchObject({
      code: 'browser_launch_failed',
      status: 503,
      message: '内置浏览器启动失败，请重试',
    })
  })
})

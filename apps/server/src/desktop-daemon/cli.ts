import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DesktopFileHandoff } from './file-handoff.ts'
import { createDesktopDaemonServer } from './http-server.ts'
import { LocalBrowserManager } from './local-browser.ts'
import { DesktopScopeController } from './scope-controller.ts'
import { createX11Client } from './x11-client.ts'

function parseArgs(argv: string[]) {
  let host = '127.0.0.1'
  let port = 9223
  let unixSocket: string | undefined
  let cdpEndpoint = 'http://127.0.0.1:9222'
  let display = process.env.DISPLAY
  let stateDir: string | undefined
  let launch = false
  let lazy = false
  let executablePath: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--host' && next) {
      host = next
      i += 1
    } else if (arg === '--port' && next) {
      const parsed = Number.parseInt(next, 10)
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid --port: ${next}`)
      }
      port = parsed
      i += 1
    } else if (arg === '--listen' && next) {
      if (!next.startsWith('unix:')) {
        throw new Error(`Invalid --listen target: ${next}`)
      }
      const socketPath = next.slice('unix:'.length)
      if (
        !socketPath
        || socketPath.length <= 1
        || !isAbsolute(socketPath)
        || socketPath.endsWith('/')
        || /[\0\r\n]/u.test(socketPath)
        || socketPath.split('/').includes('..')
      ) {
        throw new Error(`Invalid unix socket path: ${socketPath}`)
      }
      unixSocket = socketPath
      i += 1
    } else if (arg === '--state-dir' && next) {
      stateDir = resolve(next)
      i += 1
    } else if (arg === '--launch') {
      launch = true
    } else if (arg === '--lazy') {
      lazy = true
    } else if (arg === '--executable-path' && next) {
      executablePath = next
      i += 1
    } else if (arg === '--cdp-endpoint' && next) {
      cdpEndpoint = next
      i += 1
    } else if (arg === '--display' && next) {
      display = next
      i += 1
    }
  }
  return { host, port, unixSocket, cdpEndpoint, display, stateDir, launch, lazy, executablePath }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const localMode = args.launch || args.lazy
  const stateDir = args.stateDir ?? join(homedir(), '.hachimi-desktop-daemon')
  const files = new DesktopFileHandoff({ stateDir })

  const controller = localMode
    ? new DesktopScopeController({
      localBrowser: new LocalBrowserManager({
        profileDir: join(stateDir, 'browser-profile'),
        executablePath: args.executablePath,
      }),
      lazyStart: args.lazy && !args.launch,
      x11: createX11Client({ display: undefined }),
      files,
    })
    : new DesktopScopeController({
      cdpEndpoint: args.cdpEndpoint,
      x11: createX11Client({ display: args.display }),
      files,
    })

  const daemon = createDesktopDaemonServer({ controller })

  const shutdown = async () => {
    await daemon.close().catch(() => undefined)
    await controller.close().catch(() => undefined)
    process.exit(0)
  }
  process.once('SIGTERM', () => void shutdown())
  process.once('SIGINT', () => void shutdown())

  if (args.unixSocket) {
    await daemon.listenUnix(args.unixSocket)
  } else {
    await daemon.listen(args.host, args.port)
  }

  if (localMode) {
    await controller.start()
    return
  }

  // Start HTTP listener first so health checks and gateway reconcile can connect,
  // while connecting to Chrome CDP (retrying cleanly if Chrome is still starting).
  const connectWithRetry = async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await controller.start()
        return
      } catch (error) {
        if (attempt === 29) throw error
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 500))
      }
    }
  }
  await connectWithRetry()
}

main().catch((error) => {
  console.error('[hachimi-desktop-daemon] fatal:', error instanceof Error ? error.message : String(error))
  process.exit(1)
})

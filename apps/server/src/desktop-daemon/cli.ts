import { createDesktopDaemonServer } from './http-server.ts'
import { createX11Client } from './x11-client.ts'
import { DesktopScopeController } from './scope-controller.ts'

function parseArgs(argv: string[]) {
  let host = '127.0.0.1'
  let port = 9223
  let cdpEndpoint = 'http://127.0.0.1:9222'
  let display = process.env.DISPLAY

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
    } else if (arg === '--cdp-endpoint' && next) {
      cdpEndpoint = next
      i += 1
    } else if (arg === '--display' && next) {
      display = next
      i += 1
    }
  }
  return { host, port, cdpEndpoint, display }
}

async function main() {
  const { host, port, cdpEndpoint, display } = parseArgs(process.argv.slice(2))
  const controller = new DesktopScopeController({ cdpEndpoint, x11: createX11Client({ display }) })
  const daemon = createDesktopDaemonServer({ controller })

  const shutdown = async () => {
    await daemon.close().catch(() => undefined)
    await controller.close().catch(() => undefined)
    process.exit(0)
  }
  process.once('SIGTERM', () => void shutdown())
  process.once('SIGINT', () => void shutdown())

  // Start HTTP listener first so health checks and gateway reconcile can connect,
  // while connecting to Chrome CDP (retrying cleanly if Chrome is still starting).
  await daemon.listen(host, port)
  const connectWithRetry = async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await controller.start()
        return
      } catch (error) {
        if (attempt === 29) throw error
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    }
  }
  await connectWithRetry()
}

main().catch((error) => {
  console.error('[hachimi-desktop-daemon] fatal:', error instanceof Error ? error.message : String(error))
  process.exit(1)
})

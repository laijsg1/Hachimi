import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

type ClosableBrowserContext = {
  browser(): { isConnected(): boolean } | null
  on(event: 'close', listener: () => void): unknown
  off(event: 'close', listener: () => void): unknown
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function timeoutMessage(profileDir: string, timeoutMs: number, lastProbeError?: string): string {
  const suffix = lastProbeError ? `; last probe error: ${lastProbeError}` : ''
  return `Timed out waiting for CDP endpoint in ${profileDir} after ${timeoutMs}ms${suffix}`
}

/**
 * Polls DevToolsActivePort and `/json/version` until the Chromium CDP endpoint accepts HTTP 200
 * or the browser context closes / times out.
 */
export async function waitForCdpEndpoint(
  profileDir: string,
  context: ClosableBrowserContext,
  timeoutMs = 10_000,
): Promise<string> {
  const portFile = join(profileDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  const closeAbort = new AbortController()
  let closed = context.browser()?.isConnected() === false
  let lastProbeError: string | undefined

  const onClose = () => {
    closed = true
    closeAbort.abort(new Error(`Browser context exited before CDP endpoint became ready (${profileDir})`))
  }
  context.on('close', onClose)
  if (closed) onClose()

  try {
    while (true) {
      if (closed || context.browser()?.isConnected() === false) {
        throw new Error(`Browser context exited before CDP endpoint became ready (${profileDir})`)
      }

      let raw = ''
      try {
        raw = await readFile(portFile, 'utf8')
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          throw error
        }
      }

      const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? ''
      if (/^\d+$/u.test(firstLine)) {
        const port = Number(firstLine)
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          const remaining = deadline - Date.now()
          if (remaining <= 0) {
            throw new Error(timeoutMessage(profileDir, timeoutMs, lastProbeError))
          }

          const endpoint = `http://127.0.0.1:${port}`
          try {
            const signal = AbortSignal.any([closeAbort.signal, AbortSignal.timeout(Math.min(1000, remaining))])
            const response = await fetch(`${endpoint}/json/version`, { signal })
            await response.body?.cancel().catch(() => undefined)
            if (response.status === 200) {
              if (closed || context.browser()?.isConnected() === false) {
                throw new Error(`Browser context exited before CDP endpoint became ready (${profileDir})`)
              }
              if (Date.now() > deadline) {
                throw new Error(timeoutMessage(profileDir, timeoutMs, lastProbeError))
              }
              return endpoint
            }
            lastProbeError = `HTTP ${response.status}`
          } catch (error) {
            lastProbeError = formatError(error)
          }
        }
      }

      if (closed || context.browser()?.isConnected() === false) {
        throw new Error(`Browser context exited before CDP endpoint became ready (${profileDir})`)
      }

      const sleepRemaining = deadline - Date.now()
      if (sleepRemaining <= 0) {
        throw new Error(timeoutMessage(profileDir, timeoutMs, lastProbeError))
      }

      await new Promise<void>((resolve) => {
        // eslint-disable-next-line hachimi/no-fixed-wait -- Bounded backoff capped to remaining deadline polling DevToolsActivePort and /json/version readiness
        const timer = setTimeout(() => {
          closeAbort.signal.removeEventListener('abort', onAbort)
          resolve()
        }, Math.min(25, sleepRemaining))
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        closeAbort.signal.addEventListener('abort', onAbort, { once: true })
      })
    }
  } finally {
    context.off('close', onClose)
  }
}

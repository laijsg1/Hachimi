import { randomInt } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'

/**
 * Reserves and immediately releases an ephemeral loopback TCP port, avoiding any port in `excludedPorts`.
 */
export async function freePort(excludedPorts?: ReadonlySet<number>): Promise<number> {
  for (let draw = 0; draw < 16; draw += 1) {
    const listener = createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const address = listener.address()
    const closed = once(listener, 'close')
    listener.close()
    await closed
    if (!address || typeof address === 'string') throw new Error('测试端口不可用')
    if (!excludedPorts || !excludedPorts.has(address.port)) return address.port
  }
  throw new Error('未能分配未重复的测试端口')
}

/**
 * Returns true when an error or captured child output indicates an `EADDRINUSE` bind collision.
 * A structured non-`EADDRINUSE` error code takes precedence over `attemptOutput`.
 */
export function isAddrInUseFailure(error: unknown, attemptOutput = ''): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  let messageMatched = false
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const record = current as { code?: unknown; message?: unknown; cause?: unknown }
    if (typeof record.code === 'string' && record.code.length > 0) {
      return record.code === 'EADDRINUSE'
    }
    if (typeof record.message === 'string' && /\bEADDRINUSE\b/u.test(record.message)) {
      messageMatched = true
    }
    current = record.cause
  }
  if (messageMatched) return true
  return /\bEADDRINUSE\b/u.test(attemptOutput)
}

function attachOutputExcerpt(error: unknown, attemptOutput: string): Error {
  const trimmed = attemptOutput.trim()
  const excerpt = trimmed.length > 1500 ? `...${trimmed.slice(-1500)}` : trimmed
  const baseMessage = error instanceof Error ? error.message : String(error)
  return new Error(`${baseMessage}\n[captured output]\n${excerpt}`, { cause: error })
}

/**
 * Retries initial test server launch up to `maxAttempts` times ONLY when startup fails with `EADDRINUSE`,
 * allocating distinct ports and fresh stderr capture per attempt with jittered backoff.
 */
export async function launchWithPortRetry<T>(
  attempt: (context: {
    attempt: number
    allocatePort: () => Promise<number>
    captureOutput: (chunk: string) => void
  }) => Promise<T>,
  options: {
    maxAttempts?: number
    deadlineMs?: number
    onAttemptOutput?: (chunk: string) => void
    cleanupAttempt?: () => Promise<void> | void
  } = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 5
  const deadline = Date.now() + (options.deadlineMs ?? 30_000)
  const usedPorts = new Set<number>()

  for (let index = 1; index <= maxAttempts; index += 1) {
    const attemptChunks: string[] = []
    let active = true
    const allocatePort = async () => {
      const port = await freePort(usedPorts)
      usedPorts.add(port)
      return port
    }
    const captureOutput = (chunk: string) => {
      if (active) attemptChunks.push(chunk)
      options.onAttemptOutput?.(chunk)
    }

    try {
      const result = await attempt({ attempt: index, allocatePort, captureOutput })
      active = false
      return result
    } catch (error) {
      active = false
      await options.cleanupAttempt?.()
      const attemptOutput = attemptChunks.join('')
      const remaining = deadline - Date.now()
      const canRetry = index < maxAttempts && remaining > 0 && isAddrInUseFailure(error, attemptOutput)
      if (!canRetry) {
        if (!options.onAttemptOutput && attemptOutput.trim()) {
          throw attachOutputExcerpt(error, attemptOutput)
        }
        throw error
      }
      const jitterMs = Math.min(randomInt(25, 76), remaining)
      await new Promise<void>((resolve) => setTimeout(resolve, jitterMs))
      if (Date.now() >= deadline) {
        if (!options.onAttemptOutput && attemptOutput.trim()) {
          throw attachOutputExcerpt(error, attemptOutput)
        }
        throw error
      }
    }
  }

  throw new Error('端口重试次数已耗尽')
}

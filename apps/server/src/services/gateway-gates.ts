import { watchFile, unwatchFile } from 'node:fs'
import type { Stats } from 'node:fs'
import { stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { addAbortListener } from 'node:events'

type Checkpoint = 'decision_before_db' | 'decision_before_acp' | 'turn_before_commit' | 'turn_before_broadcast'

export function createGatewayGates(directory?: string) {
  return async (name: Checkpoint, signal: AbortSignal) => {
    if (!directory) return
    signal.throwIfAborted()
    const release = join(directory, name + '.release')
    const ready = Promise.withResolvers<void>()
    function onChange(stats: Stats) {
      if (stats.isFile()) ready.resolve()
    }
    watchFile(release, { interval: 40 }, onChange)
    const abort = addAbortListener(signal, () => ready.reject(signal.reason))
    try {
      await Promise.all([
        ready.promise,
        writeFile(join(directory, name + '.reached'), '', { mode: 0o600 }).then(async () => {
          try {
            onChange(await stat(release))
          } catch (error) {
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
          }
        }),
      ])
      signal.throwIfAborted()
    } finally {
      abort[Symbol.dispose]()
      unwatchFile(release, onChange)
    }
  }
}

export type GatewayGate = ReturnType<typeof createGatewayGates>

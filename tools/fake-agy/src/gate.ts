import { watchFile, unwatchFile } from 'node:fs'
import type { Stats } from 'node:fs'
import { stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { addAbortListener, once } from 'node:events'

export async function waitAtGate(directory: string | undefined, name: string, signal: AbortSignal) {
  if (!directory) throw new Error('未配置闸门目录')
  signal.throwIfAborted()
  const release = join(directory, name + '.release')
  const reached = join(directory, name + '.reached')
  const ready = Promise.withResolvers<void>()
  function onChange(stats: Stats) {
    if (stats.isFile()) ready.resolve()
  }
  watchFile(release, { interval: 40 }, onChange)
  const abort = addAbortListener(signal, () => ready.reject(signal.reason))
  try {
    await Promise.all([
      ready.promise,
      writeFile(reached, '', { mode: 0o600 }).then(async () => {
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

export async function waitForCancellation(signal: AbortSignal) {
  if (!signal.aborted) await once(signal, 'abort')
  signal.throwIfAborted()
}

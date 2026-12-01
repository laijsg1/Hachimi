import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { AgyUsageResponse } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { cachedAgyUsage, fetchAgyUsage, rememberAgyUsage } from './agy-usage-api.ts'

const initial = { usage: null as AgyUsageResponse | null, loading: true, error: false }

function createAgyUsageState(connection: ScopedConnection) {
  let state = { ...initial, usage: cachedAgyUsage(connection) ?? null }
  let lifetime: AbortController | undefined
  let pending = false
  const listeners = new Set<() => void>()

  function update(change: Partial<typeof initial>) {
    state = { ...state, ...change }
    for (const listener of listeners) listener()
  }

  async function load(fromCache: boolean) {
    const signal = lifetime?.signal
    if (!signal || signal.aborted || pending) return
    pending = true
    update({ loading: true, error: false })

    const read = async (forceRefresh: boolean) => {
      const usage = await fetchAgyUsage(connection, forceRefresh, signal)
      if (signal.aborted) return
      rememberAgyUsage(connection, usage)
      update({ usage })
    }

    try {
      if (fromCache) await read(false).catch(() => undefined)
      if (!signal.aborted) await read(true)
    } catch {
      if (!signal.aborted) update({ error: true })
    } finally {
      if (!signal.aborted) {
        pending = false
        update({ loading: false })
      }
    }
  }

  return {
    activate() {
      const controller = new AbortController()
      lifetime = controller
      pending = false
      const stop = () => controller.abort()
      connection.signal?.addEventListener('abort', stop, { once: true, signal: controller.signal })
      if (connection.signal?.aborted) stop()
      else void load(true)
      return stop
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => state,
    refresh: () => load(false),
  }
}

export function useAgyUsage(connection: ScopedConnection) {
  const bridge = useMemo(() => createAgyUsageState(connection), [connection])
  useEffect(() => bridge.activate(), [bridge])
  return { ...useSyncExternalStore(bridge.subscribe, bridge.snapshot, bridge.snapshot), refresh: bridge.refresh }
}

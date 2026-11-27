import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { AgyUsageResponse } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { fetchAgyUsage } from './agy-usage-api.ts'

const initial = { usage: null as AgyUsageResponse | null, loading: true, error: false }

function createAgyUsageState(connection: ScopedConnection) {
  let state = initial
  let lifetime: AbortController | undefined
  let pending = false
  const listeners = new Set<() => void>()

  function update(change: Partial<typeof initial>) {
    state = { ...state, ...change }
    for (const listener of listeners) listener()
  }

  async function load(forceRefresh: boolean) {
    const signal = lifetime?.signal
    if (!signal || signal.aborted || pending) return
    pending = true
    update({ loading: true, error: false })
    try {
      const usage = await fetchAgyUsage(connection, forceRefresh, signal)
      if (!signal.aborted) update({ usage })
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
      state = initial
      pending = false
      const stop = () => controller.abort()
      connection.signal?.addEventListener('abort', stop, { once: true, signal: controller.signal })
      if (connection.signal?.aborted) stop()
      else void load(false)
      return stop
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => state,
    refresh: () => load(true),
  }
}

export function useAgyUsage(connection: ScopedConnection) {
  const bridge = useMemo(() => createAgyUsageState(connection), [connection])
  useEffect(() => bridge.activate(), [bridge])
  return { ...useSyncExternalStore(bridge.subscribe, bridge.snapshot, bridge.snapshot), refresh: bridge.refresh }
}

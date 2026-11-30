import type { AmbientResponse } from '@hachimi/protocol'
import type { Connection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'
import { GatewayError } from './gateway-transport.ts'

type State = { data: AmbientResponse | null; error: boolean; busy: boolean; conflict: boolean }
const initial: State = { data: null, error: false, busy: false, conflict: false }
const stores = new Map<string, ReturnType<typeof createAmbientStore>>()

function createAmbientStore({ serverUrl, bearerToken }: Connection, onEmpty: () => void) {
  const listeners = new Set<() => void>()
  let state = initial
  let revision: number | undefined
  let lifetime: AbortController | undefined
  let dirty = false
  let loading: Promise<void> | undefined

  function update(patch: Partial<State>) {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  function retry() {
    const signal = lifetime?.signal
    if (!signal || signal.aborted) return
    dirty = true
    if (loading) return
    const api = createGatewayApi(serverUrl, bearerToken, signal)
    loading = (async () => {
      while (dirty && !signal.aborted) {
        dirty = false
        try {
          const data = await api.automation.ambient()
          if (!signal.aborted) update({ data, error: false })
        } catch {
          if (!signal.aborted) update({ error: true })
        }
      }
    })().finally(() => {
      if (signal.aborted) return
      loading = undefined
      if (dirty) retry()
    })
  }

  function disconnect() {
    lifetime?.abort()
    lifetime = undefined
    revision = undefined
    loading = undefined
    dirty = false
    if (state.busy) update({ busy: false })
  }

  function observe(connected: boolean, current: number) {
    if (!connected) return disconnect()
    lifetime ??= new AbortController()
    if (revision !== current) {
      revision = current
      retry()
    }
  }

  async function run(action: (api: GatewayApi['automation']) => Promise<void>) {
    const signal = lifetime?.signal
    if (state.busy || !signal || signal.aborted) return
    update({ busy: true, conflict: false })
    const before = revision
    try {
      await action(createGatewayApi(serverUrl, bearerToken, signal).automation)
      if (!signal.aborted && before === revision) retry()
    } catch (error) {
      if (!signal.aborted) {
        update({ conflict: error instanceof GatewayError && error.status === 409, error: !(error instanceof GatewayError && error.status === 409) })
        if (error instanceof GatewayError && error.status === 409 && before === revision) retry()
      }
    } finally {
      if (!signal.aborted) update({ busy: false })
    }
  }

  return {
    getSnapshot: () => state, observe, retry, run,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          disconnect()
          state = initial
          onEmpty()
        })
      }
    },
  }
}

export function ambientStore(serverUrl: string, bearerToken: string) {
  const key = JSON.stringify([serverUrl, bearerToken])
  const existing = stores.get(key)
  if (existing) return existing
  const store = createAmbientStore({ serverUrl, bearerToken }, () => {
    if (stores.get(key) === store) stores.delete(key)
  })
  stores.set(key, store)
  return store
}

import type { AmbientResponse } from '@hachimi/protocol'
import { getI18nSnapshot, subscribeI18n } from '../i18n/store.ts'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'
import { GatewayError } from './gateway-transport.ts'

type State = { data: AmbientResponse | null; error: boolean; busy: boolean; conflict: boolean }
const initial: State = { data: null, error: false, busy: false, conflict: false }
const stores = new Map<string, ReturnType<typeof createAmbientStore>>()

function createAmbientStore(
  key: string,
  { serverUrl, bearerToken, onUnauthorized: initialUnauthorized }: ScopedConnection,
  onEmpty: () => void,
) {
  const listeners = new Set<() => void>()
  let state = initial
  let revision: number | undefined
  let readController: AbortController | undefined
  let active = false
  let dirty = false
  let clearConflictOnLoad = false
  let loading: Promise<void> | undefined
  let onUnauthorized = initialUnauthorized
  let currentLocale = getI18nSnapshot().locale
  let unsubI18n: (() => void) | undefined

  function update(patch: Partial<State>) {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  function setConnectionHandler(handler?: () => void) {
    if (handler) onUnauthorized = handler
  }

  function clearConflict() {
    if (state.conflict) update({ conflict: false })
  }

  function load(clearConflictAfterLoad: boolean) {
    const controller = readController
    if (!active || !controller || controller.signal.aborted) return
    const { signal } = controller
    dirty = true
    if (clearConflictAfterLoad) clearConflictOnLoad = true
    if (loading) return
    const api = createGatewayApi(serverUrl, bearerToken, signal, onUnauthorized)
    const runLoop = (async () => {
      while (dirty && !signal.aborted) {
        dirty = false
        const shouldClearConflict = clearConflictOnLoad
        clearConflictOnLoad = false
        try {
          const data = await api.automation.ambient()
          if (!signal.aborted) update({ data, error: false, ...(shouldClearConflict ? { conflict: false } : {}) })
        } catch {
          if (!signal.aborted) update({ error: true })
        }
      }
    })().finally(() => {
      if (loading === runLoop) loading = undefined
      if (!signal.aborted && dirty) load(clearConflictOnLoad)
    })
    loading = runLoop
  }

  function retry() {
    clearConflict()
    load(true)
  }

  function disconnect() {
    active = false
    readController?.abort()
    readController = undefined
    revision = undefined
    loading = undefined
    dirty = false
    clearConflictOnLoad = false
    if (state.busy) update({ busy: false })
  }

  function observe(connected: boolean, current: number) {
    if (!connected) return disconnect()
    active = true
    readController ??= new AbortController()
    const nextLocale = getI18nSnapshot().locale
    if (currentLocale !== nextLocale) {
      currentLocale = nextLocale
      readController.abort()
      readController = new AbortController()
      loading = undefined
      dirty = false
      clearConflictOnLoad = false
      revision = current
      load(true)
      return
    }
    if (revision !== current) {
      const hadRevision = revision !== undefined
      revision = current
      load(hadRevision)
    }
  }

  async function run(action: (api: GatewayApi['automation']) => Promise<void>) {
    if (state.busy || !active) return
    update({ busy: true, conflict: false })
    const before = revision
    const writeSignal = new AbortController().signal
    try {
      await action(createGatewayApi(serverUrl, bearerToken, writeSignal, onUnauthorized).automation)
      const live = stores.get(key)
      if (live && live !== store) {
        live.retry()
        return
      }
      if (active && before === revision) load(true)
    } catch (error) {
      const conflict = error instanceof GatewayError && error.status === 409
      if (active) {
        update({ conflict, error: !conflict })
        if (conflict && before === revision) load(false)
      }
    } finally {
      if (active || state.busy) update({ busy: false })
    }
  }

  const store = {
    getSnapshot: () => state,
    setConnectionHandler,
    observe,
    retry,
    clearConflict,
    run,
    subscribe(listener: () => void) {
      if (listeners.size === 0 && !unsubI18n) {
        currentLocale = getI18nSnapshot().locale
        unsubI18n = subscribeI18n(() => {
          const nextLocale = getI18nSnapshot().locale
          if (nextLocale === currentLocale) return
          currentLocale = nextLocale
          if (!active) return
          readController?.abort()
          readController = new AbortController()
          loading = undefined
          dirty = false
          retry()
        })
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          unsubI18n?.()
          unsubI18n = undefined
          disconnect()
          state = initial
          onEmpty()
        })
      }
    },
  }
  return store
}

export function ambientStore(serverUrl: string, bearerToken: string, onUnauthorized?: () => void) {
  const key = JSON.stringify([serverUrl, bearerToken])
  const existing = stores.get(key)
  if (existing) {
    existing.setConnectionHandler(onUnauthorized)
    return existing
  }
  const store = createAmbientStore(key, { serverUrl, bearerToken, onUnauthorized }, () => {
    if (stores.get(key) === store) stores.delete(key)
  })
  stores.set(key, store)
  return store
}

import type { AmbientResponse } from '@hachimi/protocol'
import { getI18nSnapshot, subscribeI18n } from '../i18n/store.ts'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'
import { GatewayError } from './gateway-transport.ts'

export type AmbientSurface = 'invite' | 'apps' | 'watches' | 'global'

export type AmbientActionScope = {
  surface: AmbientSurface
  targetId?: string
  grantGeneration?: number
  label?: string
}

export type AmbientFeedback = {
  id: number
  key: string
  kind: 'conflict' | 'error'
  surface: AmbientSurface
  targetId?: string
  grantGeneration?: number
  label?: string
}

type State = {
  data: AmbientResponse | null
  error: boolean
  busy: boolean
  conflict: boolean
  feedbackByKey: Readonly<Record<string, AmbientFeedback>>
}
const initial: State = { data: null, error: false, busy: false, conflict: false, feedbackByKey: {} }
const stores = new Map<string, ReturnType<typeof createAmbientStore>>()

export function ambientFeedbackKey(scope: AmbientActionScope) {
  if (scope.surface === 'invite') {
    return `invite:${scope.targetId ?? 'unknown'}:${scope.grantGeneration ?? 0}`
  }
  if (scope.targetId) return `${scope.surface}:${scope.targetId}`
  return scope.surface
}

function feedbackMatchesSurface(feedback: AmbientFeedback, surface?: AmbientSurface) {
  if (!surface) return true
  return feedback.surface === surface || feedback.surface === 'global'
}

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
  let connGen = 0
  let opSeq = 0
  let activeOpId: number | null = null
  let feedbackSeq = 0
  let clearFeedbackThroughId: number | null = null
  let loading: Promise<void> | undefined
  let readSeq = 0
  let mutationWaiter: { minSeq: number; resolve: () => void } | null = null
  let onUnauthorized = initialUnauthorized
  let currentLocale = getI18nSnapshot().locale
  let unsubI18n: (() => void) | undefined

  function resolveMutationWaiter() {
    const waiter = mutationWaiter
    if (!waiter) return
    mutationWaiter = null
    waiter.resolve()
  }

  function update(patch: Partial<State>) {
    const next: State = { ...state, ...patch }
    next.conflict = Object.values(next.feedbackByKey).some((entry) => entry.kind === 'conflict')
    state = next
    for (const listener of listeners) listener()
  }

  function setConnectionHandler(handler?: () => void) {
    if (handler) onUnauthorized = handler
  }

  function dismissFeedback(entryKey: string) {
    if (!Object.hasOwn(state.feedbackByKey, entryKey)) return
    const nextMap: Record<string, AmbientFeedback> = {}
    for (const [k, entry] of Object.entries(state.feedbackByKey)) {
      if (k !== entryKey) nextMap[k] = entry
    }
    update({ feedbackByKey: nextMap })
  }

  function clearFeedback(surface?: AmbientSurface) {
    const entries = Object.entries(state.feedbackByKey)
    if (!entries.length) return
    let changed = false
    const nextMap: Record<string, AmbientFeedback> = {}
    for (const [k, entry] of entries) {
      if (feedbackMatchesSurface(entry, surface)) {
        changed = true
      } else {
        nextMap[k] = entry
      }
    }
    if (changed) update({ feedbackByKey: nextMap })
  }

  function refresh() {
    const controller = readController
    if (!active || !controller || controller.signal.aborted) return
    const { signal } = controller
    dirty = true
    if (loading) return
    const api = createGatewayApi(serverUrl, bearerToken, signal, onUnauthorized)
    const runLoop = (async () => {
      while (dirty && !signal.aborted) {
        dirty = false
        const seq = ++readSeq
        try {
          const data = await api.automation.ambient()
          if (signal.aborted) continue
          const clearThreshold = clearFeedbackThroughId
          if (clearThreshold !== null) clearFeedbackThroughId = null
          let nextFeedback = state.feedbackByKey
          if (clearThreshold !== null) {
            let changed = false
            const filtered: Record<string, AmbientFeedback> = {}
            for (const [k, entry] of Object.entries(state.feedbackByKey)) {
              if (entry.id <= clearThreshold) changed = true
              else filtered[k] = entry
            }
            if (changed) nextFeedback = filtered
          }
          update({
            data,
            error: false,
            feedbackByKey: nextFeedback,
          })
          if (mutationWaiter && seq >= mutationWaiter.minSeq) resolveMutationWaiter()
        } catch {
          if (!signal.aborted) {
            update({ error: true })
            if (mutationWaiter && seq >= mutationWaiter.minSeq) resolveMutationWaiter()
          }
        }
      }
    })().finally(() => {
      if (loading === runLoop) loading = undefined
      if (!signal.aborted && dirty) refresh()
    })
    loading = runLoop
  }

  function retry(surface?: AmbientSurface) {
    clearFeedback(surface)
    refresh()
  }

  function waitForPostMutationRefresh(): Promise<void> {
    if (!active || !readController || readController.signal.aborted) return Promise.resolve()
    resolveMutationWaiter()
    const minSeq = readSeq + 1
    const deferred = Promise.withResolvers<void>()
    mutationWaiter = { minSeq, resolve: deferred.resolve }
    refresh()
    return deferred.promise
  }

  function disconnect() {
    active = false
    connGen += 1
    activeOpId = null
    readController?.abort()
    readController = undefined
    revision = undefined
    loading = undefined
    dirty = false
    resolveMutationWaiter()
    if (Object.keys(state.feedbackByKey).length > 0) {
      clearFeedbackThroughId = Math.max(clearFeedbackThroughId ?? 0, feedbackSeq)
    }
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
      revision = current
      refresh()
      return
    }
    if (revision !== current) {
      revision = current
      refresh()
    }
  }

  async function run(
    action: (api: GatewayApi['automation']) => Promise<void>,
    scope: AmbientActionScope = { surface: 'global' },
  ) {
    if (state.busy || !active) return
    const opId = ++opSeq
    const startConnGen = connGen
    activeOpId = opId
    const entryKey = ambientFeedbackKey(scope)
    if (Object.hasOwn(state.feedbackByKey, entryKey)) {
      const nextMap: Record<string, AmbientFeedback> = {}
      for (const [k, entry] of Object.entries(state.feedbackByKey)) {
        if (k !== entryKey) nextMap[k] = entry
      }
      update({ busy: true, feedbackByKey: nextMap })
    } else {
      update({ busy: true })
    }
    const writeSignal = new AbortController().signal
    try {
      await action(createGatewayApi(serverUrl, bearerToken, writeSignal, onUnauthorized).automation)
      const live = stores.get(key)
      if (live && live !== store) {
        live.refresh()
        return
      }
      const isOwner = active && connGen === startConnGen && activeOpId === opId
      if (isOwner) await waitForPostMutationRefresh()
      else if (active) refresh()
    } catch (error) {
      const isConflict = error instanceof GatewayError && error.status === 409
      const isOwner = active && connGen === startConnGen && activeOpId === opId
      if (!isOwner) {
        if (active && isConflict) refresh()
        return
      }
      feedbackSeq += 1
      const entry: AmbientFeedback = {
        id: feedbackSeq,
        key: entryKey,
        kind: isConflict ? 'conflict' : 'error',
        surface: scope.surface,
        targetId: scope.targetId,
        grantGeneration: scope.grantGeneration,
        label: scope.label,
      }
      update({
        feedbackByKey: { ...state.feedbackByKey, [entryKey]: entry },
      })
      if (isConflict) refresh()
    } finally {
      if (activeOpId === opId) {
        activeOpId = null
        if (state.busy) update({ busy: false })
      }
    }
  }

  const store = {
    getSnapshot: () => state,
    setConnectionHandler,
    observe,
    refresh,
    retry,
    clearFeedback,
    dismissFeedback,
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
          refresh()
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

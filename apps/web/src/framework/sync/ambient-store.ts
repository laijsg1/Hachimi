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
}

export type AmbientFeedback = {
  id: number
  kind: 'conflict' | 'error'
  surface: AmbientSurface
  targetId?: string
}

type State = {
  data: AmbientResponse | null
  error: boolean
  busy: boolean
  conflict: boolean
  feedback: AmbientFeedback | null
}
const initial: State = { data: null, error: false, busy: false, conflict: false, feedback: null }
const stores = new Map<string, ReturnType<typeof createAmbientStore>>()

function feedbackMatchesSurface(feedback: AmbientFeedback | null, surface?: AmbientSurface) {
  if (!feedback) return false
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
  let feedbackSeq = 0
  let clearFeedbackThroughId: number | null = null
  let loading: Promise<void> | undefined
  let onUnauthorized = initialUnauthorized
  let currentLocale = getI18nSnapshot().locale
  let unsubI18n: (() => void) | undefined

  function update(patch: Partial<State>) {
    const next: State = { ...state, ...patch }
    next.conflict = next.feedback?.kind === 'conflict'
    state = next
    for (const listener of listeners) listener()
  }

  function setConnectionHandler(handler?: () => void) {
    if (handler) onUnauthorized = handler
  }

  function clearFeedback(surface?: AmbientSurface) {
    if (feedbackMatchesSurface(state.feedback, surface)) {
      update({ feedback: null })
    }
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
        try {
          const data = await api.automation.ambient()
          if (signal.aborted) continue
          const stalePreDisconnect = clearFeedbackThroughId !== null
            && state.feedback !== null
            && state.feedback.id <= clearFeedbackThroughId
          if (clearFeedbackThroughId !== null) clearFeedbackThroughId = null
          update({
            data,
            error: false,
            ...(stalePreDisconnect ? { feedback: null } : {}),
          })
        } catch {
          if (!signal.aborted) update({ error: true })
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

  function disconnect() {
    active = false
    readController?.abort()
    readController = undefined
    revision = undefined
    loading = undefined
    dirty = false
    if (state.feedback) {
      clearFeedbackThroughId = Math.max(clearFeedbackThroughId ?? 0, state.feedback.id)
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
    const clearOwn = state.feedback !== null
      && state.feedback.surface === scope.surface
      && (scope.targetId === undefined || state.feedback.targetId === scope.targetId)
    update({ busy: true, ...(clearOwn ? { feedback: null } : {}) })
    const writeSignal = new AbortController().signal
    try {
      await action(createGatewayApi(serverUrl, bearerToken, writeSignal, onUnauthorized).automation)
      const live = stores.get(key)
      if (live && live !== store) {
        live.refresh()
        return
      }
      if (active) refresh()
    } catch (error) {
      const isConflict = error instanceof GatewayError && error.status === 409
      if (active) {
        feedbackSeq += 1
        update({
          feedback: {
            id: feedbackSeq,
            kind: isConflict ? 'conflict' : 'error',
            surface: scope.surface,
            targetId: scope.targetId,
          },
        })
        if (isConflict) refresh()
      }
    } finally {
      if (active || state.busy) update({ busy: false })
    }
  }

  const store = {
    getSnapshot: () => state,
    setConnectionHandler,
    observe,
    refresh,
    retry,
    clearFeedback,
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

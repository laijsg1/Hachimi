import { useLayoutEffect, useState, useSyncExternalStore } from 'react'

export type DraftUpdater = string | ((current: string) => string)

export type DraftStore = {
  get: () => string
  set: (next: DraftUpdater) => void
  subscribe: (listener: () => void) => () => void
}

function readStoredDraft(storageKey?: string): string | null {
  if (!storageKey || typeof window === 'undefined') return null
  try {
    return window.sessionStorage.getItem(storageKey)
  } catch {
    return null
  }
}

function writeStoredDraft(storageKey: string | undefined, value: string) {
  if (!storageKey || typeof window === 'undefined') return
  try {
    if (value.trim().length > 0) window.sessionStorage.setItem(storageKey, value)
    else window.sessionStorage.removeItem(storageKey)
  } catch {
    // Ignore storage quota or private-browsing access errors
  }
}

type InternalDraftStore = DraftStore & { bindKey: (nextKey?: string) => void }

function createInternalDraftStore(initial = '', storageKey?: string): InternalDraftStore {
  let activeKey = storageKey
  let value = initial || readStoredDraft(activeKey) || ''
  const listeners = new Set<() => void>()

  const store: InternalDraftStore = {
    get: () => value,
    set: (next) => {
      const resolved = typeof next === 'function' ? next(value) : next
      if (Object.is(resolved, value)) return
      value = resolved
      writeStoredDraft(activeKey, resolved)
      for (const listener of listeners) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    bindKey: (nextKey) => {
      if (activeKey === nextKey) return
      const previousKey = activeKey
      activeKey = nextKey
      const previousValue = value
      const stored = readStoredDraft(nextKey)
      if (stored !== null && (previousKey !== undefined || !value.trim())) {
        value = stored
      } else if (previousKey === undefined) {
        if (value.trim().length > 0) writeStoredDraft(nextKey, value)
      } else {
        value = ''
      }
      if (!Object.is(value, previousValue)) {
        for (const listener of listeners) listener()
      }
    },
  }
  return store
}

export function createDraftStore(initial = '', storageKey?: string): DraftStore {
  const { get, set, subscribe } = createInternalDraftStore(initial, storageKey)
  return { get, set, subscribe }
}

export function useDraftStore(storageKey?: string): DraftStore {
  const [store] = useState(() => createInternalDraftStore('', storageKey))
  useLayoutEffect(() => {
    store.bindKey(storageKey)
  }, [store, storageKey])
  return store
}

export function useDraftValue(store: DraftStore): string {
  return useSyncExternalStore(store.subscribe, store.get, store.get)
}

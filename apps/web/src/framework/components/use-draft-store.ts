import { useState, useSyncExternalStore } from 'react'

export type DraftUpdater = string | ((current: string) => string)

export type DraftStore = {
  get: () => string
  set: (next: DraftUpdater) => void
  subscribe: (listener: () => void) => () => void
}

export function createDraftStore(initial = ''): DraftStore {
  let value = initial
  const listeners = new Set<() => void>()

  return {
    get: () => value,
    set: (next) => {
      const resolved = typeof next === 'function' ? next(value) : next
      if (Object.is(resolved, value)) return
      value = resolved
      for (const listener of listeners) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function useDraftStore(): DraftStore {
  const [store] = useState(() => createDraftStore())
  return store
}

export function useDraftValue(store: DraftStore): string {
  return useSyncExternalStore(store.subscribe, store.get, store.get)
}

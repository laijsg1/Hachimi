import { useSyncExternalStore } from 'react'
import { inCapacitor } from './native/platform.ts'

// Keep this storage key stable across routine app updates (iOS UserDefaults & macOS localStorage)
// so users who already accepted are never re-prompted after upgrading.
export const DATA_CONSENT_STORAGE_KEY = 'hachimi.data-consent.v1'
export const DATA_CONSENT_ACCEPTED_VALUE = 'accepted'

export type DataConsentStatus = 'loading' | 'required' | 'accepted'
export type DataConsentSnapshot = {
  status: DataConsentStatus
  withdrawalPersistFailed: boolean
}

export type NativeConsentStorage = {
  get: (key: string) => Promise<string | null>
  set: (key: string, value: string) => Promise<void>
  remove: (key: string) => Promise<void>
}

function readWebConsent(): DataConsentStatus | undefined {
  try {
    return globalThis.localStorage?.getItem(DATA_CONSENT_STORAGE_KEY) === DATA_CONSENT_ACCEPTED_VALUE
      ? 'accepted'
      : 'required'
  } catch {
    return undefined
  }
}

async function defaultNativeStorage(): Promise<NativeConsentStorage> {
  const { Preferences } = await import('@capacitor/preferences')
  return {
    async get(key) {
      return (await Preferences.get({ key })).value
    },
    async set(key, value) {
      await Preferences.set({ key, value })
    },
    async remove(key) {
      await Preferences.remove({ key })
    },
  }
}

export function createDataConsentStore(options: {
  isNative?: () => boolean
  nativeStorage?: NativeConsentStorage
} = {}) {
  const isNative = options.isNative ?? inCapacitor
  const native = isNative()
  let snapshot: DataConsentSnapshot = {
    status: native ? 'loading' : (readWebConsent() ?? 'required'),
    withdrawalPersistFailed: false,
  }
  let generation = 0
  let initialized = false
  let listenerAttached = false
  const listeners = new Set<() => void>()

  function updateSnapshot(status: DataConsentStatus, withdrawalPersistFailed = snapshot.withdrawalPersistFailed) {
    if (snapshot.status === status && snapshot.withdrawalPersistFailed === withdrawalPersistFailed) return
    snapshot = { status, withdrawalPersistFailed }
    for (const listener of listeners) listener()
  }

  async function resolveNativeStorage() {
    return options.nativeStorage ?? defaultNativeStorage()
  }

  function handleStorage(event: StorageEvent) {
    if (event.key !== null && event.key !== DATA_CONSENT_STORAGE_KEY) return
    if (snapshot.withdrawalPersistFailed) return
    generation++
    const current = readWebConsent()
    if (!current) {
      updateSnapshot('required', snapshot.withdrawalPersistFailed)
      return
    }
    updateSnapshot(current, current === 'accepted' ? false : snapshot.withdrawalPersistFailed)
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => snapshot,
    async init() {
      if (!native) {
        if (!listenerAttached && typeof globalThis.window?.addEventListener === 'function') {
          listenerAttached = true
          globalThis.window.addEventListener('storage', handleStorage)
        }
        const current = readWebConsent()
        if (!initialized) {
          initialized = true
          if (current) updateSnapshot(current, current === 'accepted' ? false : snapshot.withdrawalPersistFailed)
        }
        return snapshot
      }
      if (initialized) return snapshot
      initialized = true
      const expectedGen = generation
      try {
        const store = await resolveNativeStorage()
        const value = await store.get(DATA_CONSENT_STORAGE_KEY)
        if (generation !== expectedGen) return snapshot
        updateSnapshot(value === DATA_CONSENT_ACCEPTED_VALUE ? 'accepted' : 'required', false)
      } catch {
        if (generation !== expectedGen) return snapshot
        updateSnapshot('required', false)
      }
      return snapshot
    },
    async accept() {
      generation++
      if (native) {
        try {
          const store = await resolveNativeStorage()
          await store.set(DATA_CONSENT_STORAGE_KEY, DATA_CONSENT_ACCEPTED_VALUE)
        } catch {
          // Fall back to in-memory acceptance for the current session when storage is unavailable.
        }
      } else {
        try {
          globalThis.localStorage?.setItem(DATA_CONSENT_STORAGE_KEY, DATA_CONSENT_ACCEPTED_VALUE)
        } catch {
          // Fall back to in-memory acceptance for the current session when storage is unavailable.
        }
      }
      updateSnapshot('accepted', false)
    },
    async withdraw() {
      const expectedGen = ++generation
      updateSnapshot('required', false)
      let persistFailed = false
      if (native) {
        try {
          const store = await resolveNativeStorage()
          await store.remove(DATA_CONSENT_STORAGE_KEY)
        } catch {
          persistFailed = true
        }
      } else {
        try {
          globalThis.localStorage?.removeItem(DATA_CONSENT_STORAGE_KEY)
        } catch {
          persistFailed = true
        }
      }
      if (generation !== expectedGen) return
      if (persistFailed) updateSnapshot('required', true)
    },
    dispose() {
      if (listenerAttached && typeof globalThis.window?.removeEventListener === 'function') {
        listenerAttached = false
        globalThis.window.removeEventListener('storage', handleStorage)
      }
    },
  }
}

export const dataConsentStore = createDataConsentStore()

export function useDataConsent() {
  return useSyncExternalStore(dataConsentStore.subscribe, dataConsentStore.snapshot)
}

export function initDataConsent() {
  return dataConsentStore.init()
}

export function acceptDataConsent() {
  return dataConsentStore.accept()
}

export function withdrawDataConsent() {
  return dataConsentStore.withdraw()
}

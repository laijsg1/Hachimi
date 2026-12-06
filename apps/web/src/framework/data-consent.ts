import { useSyncExternalStore } from 'react'
import { inCapacitor } from './native/platform.ts'

export const DATA_CONSENT_STORAGE_KEY = 'hachimi.data-consent.v1'
export const DATA_CONSENT_ACCEPTED_VALUE = 'accepted'

export type DataConsentStatus = 'loading' | 'required' | 'accepted'
export type DataConsentSnapshot = { status: DataConsentStatus }

export type NativeConsentStorage = {
  get: (key: string) => Promise<string | null>
  set: (key: string, value: string) => Promise<void>
  remove: (key: string) => Promise<void>
}

function readWebConsent(): DataConsentStatus {
  try {
    return globalThis.localStorage?.getItem(DATA_CONSENT_STORAGE_KEY) === DATA_CONSENT_ACCEPTED_VALUE
      ? 'accepted'
      : 'required'
  } catch {
    return 'required'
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
  let status: DataConsentStatus = native ? 'loading' : readWebConsent()
  let snapshot: DataConsentSnapshot = { status }
  let generation = 0
  let initialized = false
  let listenerAttached = false
  const listeners = new Set<() => void>()

  function setStatus(next: DataConsentStatus) {
    if (status === next) return
    status = next
    snapshot = { status }
    for (const listener of listeners) listener()
  }

  async function resolveNativeStorage() {
    return options.nativeStorage ?? defaultNativeStorage()
  }

  function handleStorage(event: StorageEvent) {
    if (event.key !== null && event.key !== DATA_CONSENT_STORAGE_KEY) return
    if (event.key === DATA_CONSENT_STORAGE_KEY) {
      generation++
      setStatus(event.newValue === DATA_CONSENT_ACCEPTED_VALUE ? 'accepted' : 'required')
      return
    }
    generation++
    setStatus(readWebConsent())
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
          setStatus(current)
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
        setStatus(value === DATA_CONSENT_ACCEPTED_VALUE ? 'accepted' : 'required')
      } catch {
        if (generation !== expectedGen) return snapshot
        setStatus('required')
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
      setStatus('accepted')
    },
    async withdraw() {
      generation++
      if (native) {
        try {
          const store = await resolveNativeStorage()
          await store.remove(DATA_CONSENT_STORAGE_KEY)
        } catch {
          // Fall back to in-memory withdrawal for the current session.
        }
      } else {
        try {
          globalThis.localStorage?.removeItem(DATA_CONSENT_STORAGE_KEY)
        } catch {
          // Fall back to in-memory withdrawal for the current session.
        }
      }
      setStatus('required')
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

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { VoiceConfigPatch, VoiceConfigResponse, VoiceUpstreamProvider } from '@hachimi/protocol'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'

type VoiceConfigSnapshot = {
  config?: VoiceConfigResponse
  errorKey?: MessageKey
  busy: boolean
  loading: boolean
}

type StoreEntry = {
  identity: string
  snapshot: VoiceConfigSnapshot
  loaded: boolean
  activeRequest?: Promise<void>
  controller?: AbortController
  refCount: number
}

const emptySnapshot: VoiceConfigSnapshot = {
  config: undefined,
  errorKey: undefined,
  busy: false,
  loading: false,
}

const entries = new Map<string, StoreEntry>()
const listeners = new Set<() => void>()

const errorMessageKeys: Readonly<Record<string, MessageKey>> = {
  forbidden: 'settings.voice.error.forbidden',
  vault_locked: 'settings.voice.error.vaultLocked',
  vault_unconfigured: 'settings.voice.error.vaultUnconfigured',
}

function notify() {
  for (const listener of listeners) listener()
}

function updateEntry(entry: StoreEntry, patch: Partial<VoiceConfigSnapshot>) {
  entry.snapshot = { ...entry.snapshot, ...patch }
  notify()
}

function connectionIdentity(serverUrl: string, bearerToken: string) {
  return JSON.stringify([serverUrl, bearerToken])
}

function errorKeyFor(error: unknown): MessageKey {
  const code = error instanceof GatewayError ? error.code : undefined
  if (code && Object.hasOwn(errorMessageKeys, code)) return errorMessageKeys[code]!
  return 'settings.voice.error.requestFailed'
}

function getOrCreateEntry(identity: string): StoreEntry {
  let entry = entries.get(identity)
  if (!entry) {
    entry = { identity, snapshot: emptySnapshot, loaded: false, refCount: 0 }
    entries.set(identity, entry)
  }
  return entry
}

async function fetchConfig(entry: StoreEntry, connection: ScopedConnection) {
  if (entry.activeRequest) return entry.activeRequest
  const controller = new AbortController()
  entry.controller = controller
  updateEntry(entry, { loading: true, errorKey: undefined })

  const work = (async () => {
    try {
      const api = createGatewayApi(connection.serverUrl, connection.bearerToken, controller.signal, connection.onUnauthorized).voice
      const next = await api.getConfig()
      if (!controller.signal.aborted) {
        entry.loaded = true
        updateEntry(entry, { config: next, loading: false })
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        updateEntry(entry, { errorKey: errorKeyFor(error), loading: false })
      }
    } finally {
      entry.activeRequest = undefined
      if (!controller.signal.aborted && entry.snapshot.loading) {
        updateEntry(entry, { loading: false })
      }
    }
  })()

  entry.activeRequest = work
  return work
}

export function clearVoiceConfigCache() {
  for (const entry of entries.values()) {
    entry.controller?.abort()
  }
  entries.clear()
  notify()
}

function subscribeVoiceConfig(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useVoiceConfig(connection: ScopedConnection, connected: boolean) {
  const { t } = useI18n()
  const { serverUrl, bearerToken, onUnauthorized } = connection
  const identity = connectionIdentity(serverUrl, bearerToken)
  const snapshot = useSyncExternalStore(
    subscribeVoiceConfig,
    () => (connected && bearerToken ? (entries.get(identity)?.snapshot ?? emptySnapshot) : emptySnapshot),
    () => emptySnapshot,
  )

  useEffect(() => {
    if (!connected || !bearerToken) return
    const entry = getOrCreateEntry(identity)
    entry.refCount += 1
    if (!entry.loaded && !entry.activeRequest) {
      void fetchConfig(entry, { serverUrl, bearerToken, onUnauthorized })
    }
    return () => {
      entry.refCount -= 1
      if (entry.refCount <= 0) {
        entry.controller?.abort()
        entry.controller = undefined
        entry.activeRequest = undefined
        entries.delete(identity)
      }
    }
  }, [connected, identity, serverUrl, bearerToken, onUnauthorized])

  const refresh = useCallback(async () => {
    if (!connected || !bearerToken) return
    const entry = getOrCreateEntry(identity)
    await fetchConfig(entry, { serverUrl, bearerToken, onUnauthorized })
  }, [connected, identity, serverUrl, bearerToken, onUnauthorized])

  const mutate = useCallback(async (work: (api: ReturnType<typeof createGatewayApi>['voice']) => Promise<VoiceConfigResponse>) => {
    if (!connected || !bearerToken) return false
    const entry = getOrCreateEntry(identity)
    if (entry.snapshot.busy) return false
    updateEntry(entry, { busy: true, errorKey: undefined })
    try {
      const controller = new AbortController()
      const api = createGatewayApi(serverUrl, bearerToken, controller.signal, onUnauthorized).voice
      const next = await work(api)
      entry.loaded = true
      updateEntry(entry, { config: next, busy: false })
      return true
    } catch (error) {
      updateEntry(entry, { errorKey: errorKeyFor(error), busy: false })
      return false
    }
  }, [connected, identity, serverUrl, bearerToken, onUnauthorized])

  const patchConfig = useCallback((patch: VoiceConfigPatch) => mutate((api) => api.patchConfig(patch)), [mutate])
  const deleteKey = useCallback((provider: VoiceUpstreamProvider) => mutate((api) => api.deleteKey(provider)), [mutate])

  return {
    config: snapshot.config,
    error: snapshot.errorKey ? t(snapshot.errorKey) : '',
    busy: snapshot.busy,
    loading: snapshot.loading,
    refresh,
    patchConfig,
    deleteKey,
  }
}

export type VoiceConfigModel = ReturnType<typeof useVoiceConfig>

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { VoiceConfigPatch, VoiceConfigResponse, VoiceUpstreamProvider } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'

type VoiceConfigSnapshot = {
  config?: VoiceConfigResponse
  error: string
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
  error: '',
  busy: false,
  loading: false,
}

const entries = new Map<string, StoreEntry>()
const listeners = new Set<() => void>()

const errorMessages: Readonly<Record<string, string>> = {
  forbidden: '当前设备无权修改语音配置（仅主设备可管理）。',
  vault_locked: '保险库已锁定，请恢复网关密钥后重试。',
  vault_unconfigured: '网关尚未配置保险库密钥。',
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

function formatError(error: unknown) {
  const code = error instanceof GatewayError ? error.code : undefined
  if (code && Object.hasOwn(errorMessages, code)) return errorMessages[code]!
  return '语音配置请求失败，请检查输入后重试。'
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
  updateEntry(entry, { loading: true, error: '' })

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
        updateEntry(entry, { error: formatError(error), loading: false })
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

export function useVoiceConfig(connection: ScopedConnection, connected: boolean) {
  const { serverUrl, bearerToken, onUnauthorized } = connection
  const identity = connectionIdentity(serverUrl, bearerToken)
  const snapshot = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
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
    updateEntry(entry, { busy: true, error: '' })
    try {
      const controller = new AbortController()
      const api = createGatewayApi(serverUrl, bearerToken, controller.signal, onUnauthorized).voice
      const next = await work(api)
      entry.loaded = true
      updateEntry(entry, { config: next, busy: false })
      return true
    } catch (error) {
      updateEntry(entry, { error: formatError(error), busy: false })
      return false
    }
  }, [connected, identity, serverUrl, bearerToken, onUnauthorized])

  const patchConfig = useCallback((patch: VoiceConfigPatch) => mutate((api) => api.patchConfig(patch)), [mutate])
  const deleteKey = useCallback((provider: VoiceUpstreamProvider) => mutate((api) => api.deleteKey(provider)), [mutate])

  return {
    config: snapshot.config,
    error: snapshot.error,
    busy: snapshot.busy,
    loading: snapshot.loading,
    refresh,
    patchConfig,
    deleteKey,
  }
}

export type VoiceConfigModel = ReturnType<typeof useVoiceConfig>

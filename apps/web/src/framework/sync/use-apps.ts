import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'
import type { AppsApi } from './apps-api.ts'
import { clearComposioCatalog, useComposioCatalog } from './use-composio-catalog.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'

const messageKeys: Readonly<Record<string, MessageKey>> = {
  apps_tool_write_approval_required: 'apps.error.writeApprovalRequired',
  apps_oauth_callback_invalid: 'apps.error.oauthCallbackInvalid',
  apps_oauth_redirect_unconfigured: 'apps.error.oauthRedirectUnconfigured',
  apps_composio_broker_failed: 'apps.error.composioBrokerFailed',
  apps_composio_installation_rejected: 'apps.error.composioInstallationRejected',
  apps_composio_upstream_failed: 'apps.error.composioUpstreamFailed',
  apps_connection_changed: 'apps.error.connectionChanged',
  apps_composio_draft_required: 'apps.error.draftRequired',
  vault_unconfigured: 'apps.error.vaultUnconfigured',
}

export type PendingOAuthEntry = {
  accountId: string
  toolkit: string
  mode: 'managed' | 'custom'
  source: 'catalog' | 'account'
  authorizeUrl: string
  state: string
  expiresAtMs: number
}

type Data = Awaited<ReturnType<AppsApi['composio']>>
type ErrorState = { key: MessageKey; source: 'load' | 'reload' | 'mutate' | 'sync' }
const accountCache = new Map<string, Data>()
const pendingOAuthMap = new Map<string, Map<string, PendingOAuthEntry>>()
const appsMutatedListeners = new Map<string, Set<(origin?: object) => void>>()

function subscribeAppsMutated(identity: string, listener: (origin?: object) => void) {
  let set = appsMutatedListeners.get(identity)
  if (!set) {
    set = new Set()
    appsMutatedListeners.set(identity, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) appsMutatedListeners.delete(identity)
  }
}

function notifyAppsMutated(identity: string, origin?: object) {
  appsMutatedListeners.get(identity)?.forEach((listener) => listener(origin))
}

function readPendingSnapshot(identity: string, now = Date.now()): Map<string, PendingOAuthEntry> {
  const existing = pendingOAuthMap.get(identity)
  if (!existing) return new Map()
  const next = new Map<string, PendingOAuthEntry>()
  let changed = false
  for (const [accountId, entry] of existing) {
    if (entry.expiresAtMs <= now) changed = true
    else next.set(accountId, entry)
  }
  if (changed) {
    if (next.size === 0) pendingOAuthMap.delete(identity)
    else pendingOAuthMap.set(identity, next)
  }
  return next
}

function prunePendingWithData(identity: string, fresh: Data, now = Date.now()): Map<string, PendingOAuthEntry> | undefined {
  const existing = pendingOAuthMap.get(identity)
  if (!existing || existing.size === 0) return undefined
  const byId = new Map(fresh.accounts.map((account) => [account.id, account]))
  let changed = false
  for (const [accountId, entry] of existing) {
    const account = byId.get(accountId)
    if (!account || account.status === 'ready' || entry.expiresAtMs <= now) {
      existing.delete(accountId)
      changed = true
    }
  }
  if (!changed) return undefined
  if (existing.size === 0) pendingOAuthMap.delete(identity)
  return new Map(existing)
}

const read = (api: AppsApi) => api.composio()

export function useApps({ serverUrl, bearerToken, signal: connectionSignal, onUnauthorized }: ScopedConnection, connected: boolean, revision: number) {
  const { t } = useI18n()
  const identity = JSON.stringify([serverUrl, bearerToken])
  const [state, setState] = useState<{ identity: string; data: Data }>()
  const [manualLinksState, setManualLinksState] = useState<{ identity: string; links: ReadonlyMap<string, PendingOAuthEntry> }>(() => ({
    identity,
    links: readPendingSnapshot(identity),
  }))
  const [validated, setValidated] = useState('')
  const data = connected ? (state?.identity === identity ? state.data : accountCache.get(identity)) : undefined
  const emptyLinks = useMemo(() => new Map<string, PendingOAuthEntry>(), [])
  const manualLinks = useMemo(() => (connected
    ? (manualLinksState.identity === identity ? manualLinksState.links : readPendingSnapshot(identity))
    : emptyLinks), [connected, emptyLinks, identity, manualLinksState])

  const setData = useCallback((value: Data | undefined) => {
    if (value) {
      accountCache.set(identity, value)
      setState({ identity, data: value })
      const pruned = prunePendingWithData(identity, value)
      if (pruned) setManualLinksState({ identity, links: pruned })
    } else {
      accountCache.delete(identity)
      setState(undefined)
    }
  }, [identity])

  const setManualLink = useCallback((entry: PendingOAuthEntry) => {
    const map = readPendingSnapshot(identity)
    map.set(entry.accountId, entry)
    pendingOAuthMap.set(identity, map)
    setManualLinksState({ identity, links: new Map(map) })
  }, [identity])

  const clearManualLink = useCallback((accountId: string) => {
    const map = pendingOAuthMap.get(identity)
    if (!map || !map.has(accountId)) return
    map.delete(accountId)
    if (map.size === 0) pendingOAuthMap.delete(identity)
    setManualLinksState({ identity, links: new Map(map) })
  }, [identity])

  const clearAllManualLinks = useCallback((targetIdentity: string) => {
    pendingOAuthMap.delete(targetIdentity)
    setManualLinksState({ identity: targetIdentity, links: new Map() })
  }, [])

  const [errorState, setErrorState] = useState<ErrorState | null>(null)
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [locked, setLocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const securityVersion = useRef(0)
  const loadedRevision = useRef(revision)
  const lifetime = useRef<{ controller: AbortController; readApi: AppsApi; writeApi: AppsApi; needsRefresh: boolean }>(null)

  const failure = useCallback((error: unknown, source: ErrorState['source'] = 'load') => {
    const code = error instanceof GatewayError ? error.code : undefined
    if (code === 'vault_locked' || (error instanceof GatewayError && error.status === 401)) {
      securityVersion.current += 1
      setData(undefined)
      clearComposioCatalog(identity)
      clearAllManualLinks(identity)
    }
    setLocked(code === 'vault_locked')
    if (code === 'vault_locked') setErrorState(null)
    else setErrorState({
      key: code && Object.hasOwn(messageKeys, code) ? messageKeys[code]! : 'apps.error.requestFailed',
      source,
    })
  }, [clearAllManualLinks, identity, setData])

  const catalogFailure = useCallback((error: unknown) => failure(error, 'load'), [failure])
  const catalog = useComposioCatalog({ serverUrl, bearerToken, onUnauthorized }, connected && !locked && data?.managedBroker === true, catalogRevision, catalogFailure)

  const syncAfterIdle = useCallback((current: NonNullable<typeof lifetime.current>) => {
    if (current.controller.signal.aborted || active.current || !current.needsRefresh) return
    current.needsRefresh = false
    active.current = true
    setBusy(true)
    const version = securityVersion.current
    void read(current.readApi).then((next) => {
      if (!current.controller.signal.aborted && securityVersion.current === version) {
        setData(next)
        setLocked(false)
      }
    }).catch((error: unknown) => {
      if (!current.controller.signal.aborted && securityVersion.current === version) failure(error, 'sync')
    }).finally(() => {
      active.current = false
      if (!current.controller.signal.aborted) {
        setBusy(false)
        syncAfterIdle(current)
      }
    })
  }, [failure, setData])

  useEffect(() => {
    if (!connected) {
      setData(undefined)
      clearComposioCatalog(identity)
      clearAllManualLinks(identity)
      setValidated('')
      setErrorState(null)
      return
    }
    setManualLinksState({ identity, links: readPendingSnapshot(identity) })
    const controller = new AbortController()
    setErrorState(null)
    setLocked(false)
    setValidated('')
    setBusy(true)
    const readApi = createGatewayApi(serverUrl, bearerToken, controller.signal, onUnauthorized).apps
    const writeApi = createGatewayApi(serverUrl, bearerToken, connectionSignal ?? new AbortController().signal, onUnauthorized).apps
    const version = securityVersion.current
    const current = { controller, readApi, writeApi, needsRefresh: false }
    lifetime.current = current
    active.current = true
    void read(readApi).then((next) => {
      if (!controller.signal.aborted && securityVersion.current === version) setData(next)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && securityVersion.current === version) failure(error, 'load')
    }).finally(() => {
      if (!controller.signal.aborted) {
        active.current = false
        setBusy(false)
        setValidated(identity)
        syncAfterIdle(current)
      }
    })
    return () => { controller.abort(); lifetime.current = null; active.current = false }
  }, [serverUrl, bearerToken, connectionSignal, onUnauthorized, connected, failure, identity, setData, clearAllManualLinks, syncAfterIdle])

  useEffect(() => {
    if (!connected) return
    return subscribeAppsMutated(identity, (origin) => {
      setManualLinksState({ identity, links: readPendingSnapshot(identity) })
      const current = lifetime.current
      if (!current || current.controller.signal.aborted || origin === current) return
      current.needsRefresh = true
      syncAfterIdle(current)
    })
  }, [connected, identity, syncAfterIdle])

  useEffect(() => {
    if (!connected || manualLinks.size === 0) return
    const now = Date.now()
    let earliest = Infinity
    let hasExpired = false
    for (const entry of manualLinks.values()) {
      if (entry.expiresAtMs <= now) hasExpired = true
      else if (entry.expiresAtMs < earliest) earliest = entry.expiresAtMs
    }
    const delay = hasExpired ? 0 : Math.max(0, earliest - now)
    const timer = setTimeout(() => {
      setManualLinksState({ identity, links: readPendingSnapshot(identity) })
    }, delay)
    return () => clearTimeout(timer)
  }, [connected, identity, manualLinks])

  const run = useCallback(async <T,>(action: (api: AppsApi) => Promise<T>, refresh = true): Promise<{ value: T } | undefined> => {
    const current = lifetime.current
    if (active.current || !current) return
    const { readApi, writeApi, controller } = current
    const version = securityVersion.current
    active.current = true
    setBusy(true)
    setErrorState(null)
    try {
      const value = await action(writeApi)
      if (controller.signal.aborted) {
        if (refresh) {
          await read(writeApi).then((next) => {
            accountCache.set(identity, next)
            prunePendingWithData(identity, next)
          }).catch(() => undefined)
        }
        notifyAppsMutated(identity, current)
        return { value }
      }
      const next = refresh ? await read(readApi) : undefined
      if (controller.signal.aborted || securityVersion.current !== version) {
        if (next) {
          accountCache.set(identity, next)
          prunePendingWithData(identity, next)
        }
        notifyAppsMutated(identity, current)
        return { value }
      }
      if (next) setData(next)
      setLocked(false)
      notifyAppsMutated(identity, current)
      return { value }
    } catch (error) {
      if (!controller.signal.aborted && securityVersion.current === version) {
        let denied = error instanceof GatewayError && (error.code === 'vault_locked' || error.status === 401)
        if (denied) failure(error, 'mutate')
        if (refresh && !denied) {
          const next = await read(readApi).catch((readError: unknown) => {
            if (readError instanceof GatewayError && (readError.code === 'vault_locked' || readError.status === 401)) {
              denied = true
              if (!controller.signal.aborted) failure(readError, 'mutate')
            }
          })
          if (!controller.signal.aborted && securityVersion.current === version && next) setData(next)
        }
        if (!denied && !controller.signal.aborted) failure(error, 'mutate')
      }
    } finally {
      active.current = false
      if (!controller.signal.aborted) {
        setBusy(false)
        syncAfterIdle(current)
      }
    }
  }, [failure, identity, setData, syncAfterIdle])

  const reloadAccounts = useCallback(async () => {
    const current = lifetime.current
    if (active.current || !current) return
    const { readApi, controller } = current
    const version = securityVersion.current
    active.current = true
    setBusy(true)
    setErrorState(null)
    try {
      const next = await readApi.composio({ refresh: true })
      if (controller.signal.aborted || securityVersion.current !== version) return
      setData(next)
      setLocked(false)
    } catch (error) {
      if (!controller.signal.aborted && securityVersion.current === version) failure(error, 'reload')
    } finally {
      active.current = false
      if (!controller.signal.aborted) {
        setBusy(false)
        syncAfterIdle(current)
      }
    }
  }, [failure, setData, syncAfterIdle])

  useEffect(() => {
    if (!connected || busy || active.current || loadedRevision.current === revision) return
    loadedRevision.current = revision
    const current = lifetime.current
    if (!current) return
    const { readApi, controller } = current
    const version = securityVersion.current
    active.current = true
    setBusy(true)
    void read(readApi).then((next) => {
      if (controller.signal.aborted || securityVersion.current !== version) return
      setData(next)
      setLocked(false)
      setErrorState((prior) => (prior?.source === 'reload' ? prior : null))
    }).catch((error: unknown) => {
      if (controller.signal.aborted || securityVersion.current !== version) return
      const code = error instanceof GatewayError ? error.code : undefined
      if (code === 'vault_locked' || (error instanceof GatewayError && error.status === 401)) {
        failure(error, 'sync')
      } else {
        setErrorState((prior) => (prior?.source === 'reload' ? prior : {
          key: code && Object.hasOwn(messageKeys, code) ? messageKeys[code]! : 'apps.error.requestFailed',
          source: 'sync',
        }))
      }
    }).finally(() => {
      active.current = false
      if (!controller.signal.aborted) {
        setBusy(false)
        syncAfterIdle(current)
      }
    })
  }, [connected, busy, revision, failure, setData, syncAfterIdle])

  function refresh() {
    setCatalogRevision((value) => value + 1)
    return reloadAccounts()
  }

  return {
    data,
    error: errorState ? t(errorState.key) : '',
    busy: busy || (connected && validated !== identity),
    locked,
    manualLinks,
    setManualLink,
    clearManualLink,
    run,
    reload: refresh,
    catalog,
  }
}

export type AppsModel = ReturnType<typeof useApps>

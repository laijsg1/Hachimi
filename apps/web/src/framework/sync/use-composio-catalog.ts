import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComposioToolkit } from '@hachimi/protocol'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'

type Result = {
  serverUrl: string
  bearerToken: string
  query: string
  revision: number
  retryCount: number
  generation: number
  toolkits: ComposioToolkit[]
  failed: boolean
  errorCode?: string
}

type LastSuccess = {
  serverUrl: string
  bearerToken: string
  generation: number
  toolkits: ComposioToolkit[]
}

const catalogErrorKeys: Readonly<Record<string, MessageKey>> = {
  apps_composio_broker_failed: 'apps.error.composioBrokerFailed',
  apps_composio_installation_rejected: 'apps.error.composioInstallationRejected',
  apps_composio_upstream_failed: 'apps.error.composioUpstreamFailed',
  apps_connection_changed: 'apps.error.connectionChanged',
  vault_unconfigured: 'apps.error.vaultUnconfigured',
}

const catalogCache = new Map<string, ComposioToolkit[]>()
const catalogGeneration = new Map<string, number>()

export function clearComposioCatalog(identity: string) {
  catalogCache.delete(identity)
  catalogGeneration.set(identity, (catalogGeneration.get(identity) ?? 0) + 1)
}

export function useComposioCatalog(
  { serverUrl, bearerToken, onUnauthorized }: ScopedConnection,
  enabled: boolean,
  revision: number,
  failure: (error: unknown) => void,
) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [retryCount, setRetryCount] = useState(0)
  const [result, setResult] = useState<Result>()
  const [lastSuccess, setLastSuccess] = useState<LastSuccess>()
  const loadedRevision = useRef(revision)
  const loadedRetry = useRef(retryCount)
  const requestIdRef = useRef(0)
  const search = query.trim()
  const identity = JSON.stringify([serverUrl, bearerToken])

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal, onUnauthorized).apps
    const generation = catalogGeneration.get(identity) ?? 0
    const retrying = retryCount !== loadedRetry.current
    const refresh = revision !== loadedRevision.current || retrying
    const requestId = ++requestIdRef.current
    const load = () => {
      void api.toolkits(search, { refresh }).then(({ toolkits }) => {
        if (!controller.signal.aborted && requestId === requestIdRef.current && generation === (catalogGeneration.get(identity) ?? 0)) {
          loadedRevision.current = revision
          loadedRetry.current = retryCount
          if (!search) catalogCache.set(identity, toolkits)
          setLastSuccess({ serverUrl, bearerToken, generation, toolkits })
          setResult({ serverUrl, bearerToken, query: search, revision, retryCount, generation, toolkits, failed: false })
        }
      }).catch((error: unknown) => {
        if (error instanceof GatewayError && (error.status === 401 || error.code === 'vault_locked')) {
          if (!controller.signal.aborted && requestId === requestIdRef.current) {
            loadedRevision.current = revision
            loadedRetry.current = retryCount
            failure(error)
          }
          return
        }
        if (!controller.signal.aborted && requestId === requestIdRef.current && generation === (catalogGeneration.get(identity) ?? 0)) {
          loadedRevision.current = revision
          loadedRetry.current = retryCount
          setResult({
            serverUrl, bearerToken, query: search, revision, retryCount, generation,
            toolkits: [], failed: true, errorCode: error instanceof GatewayError ? error.code : undefined,
          })
        }
      })
    }
    const timer = search && !retrying ? setTimeout(load, 200) : undefined
    if (!search || retrying) load()
    return () => { clearTimeout(timer); controller.abort() }
  }, [serverUrl, bearerToken, onUnauthorized, enabled, search, revision, retryCount, identity, failure])

  const retry = useCallback(() => {
    setRetryCount((count) => count + 1)
  }, [])

  const currentGen = catalogGeneration.get(identity) ?? 0
  const matched = enabled && result?.serverUrl === serverUrl && result.bearerToken === bearerToken
    && result.query === search && result.revision === revision && result.retryCount === retryCount
    && result.generation === currentGen ? result : undefined
  const cached = !search ? catalogCache.get(identity) : undefined
  const priorSuccess = lastSuccess?.serverUrl === serverUrl && lastSuccess.bearerToken === bearerToken
    && lastSuccess.generation === currentGen ? lastSuccess.toolkits : undefined
  const isForcedRefresh = (revision > 0 && result?.revision !== revision) || (retryCount > 0 && result?.retryCount !== retryCount)
  const pending = enabled && !matched && (!cached || isForcedRefresh)
  const failed = !pending && Boolean(matched?.failed)
  const errorKey: MessageKey = matched?.errorCode && Object.hasOwn(catalogErrorKeys, matched.errorCode)
    ? catalogErrorKeys[matched.errorCode]! : 'apps.composio.catalogUnavailable'

  return {
    query,
    setQuery,
    pending,
    failed,
    error: failed ? t(errorKey) : '',
    retry,
    toolkits: matched ? matched.toolkits : (cached ?? priorSuccess ?? []),
  }
}

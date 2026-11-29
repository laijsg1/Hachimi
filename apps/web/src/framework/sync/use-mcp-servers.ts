import { useState } from 'react'
import type { AppGrants } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'
import type { AppsApi } from './apps-api.ts'
import { useAutomationResource } from './use-automation.ts'

const loadMcp = (api: GatewayApi) => api.apps.mcp()

export function useMcpServers(connection: ScopedConnection, revision: number) {
  const { data, error, retry } = useAutomationResource(connection, revision, loadMcp)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(false)

  async function apply<T>(operation: (api: AppsApi) => Promise<T>, refresh = true): Promise<{ value: T } | undefined> {
    if (busy) return
    const { serverUrl, bearerToken, signal, onUnauthorized } = connection
    const api = createGatewayApi(serverUrl, bearerToken, signal ?? new AbortController().signal, onUnauthorized).apps
    setBusy(true)
    setFailure(false)
    try {
      const value = await operation(api)
      if (refresh) retry()
      return { value }
    } catch {
      setFailure(true)
      if (refresh) retry()
    } finally { setBusy(false) }
  }

  return {
    data, error, retry, busy, failure,
    setEnabled: (id: string, enabled: boolean) => apply((api) => api.serverEnabled(id, enabled)),
    grant: (id: string, changes: AppGrants) => apply((api) => api.serverGrants(id, changes)),
    test: (id: string) => apply((api) => api.testServer(id)),
    startOauth: (id: string) => apply((api) => api.startServerOauth(id), false),
    completeOauth: (callbackUrl: string) => apply((api) => api.complete(callbackUrl)),
    remove: (id: string) => apply((api) => api.removeServer(id)),
  }
}

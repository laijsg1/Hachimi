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

  async function apply(operation: (api: AppsApi) => Promise<unknown>) {
    if (busy) return
    const { serverUrl, bearerToken, signal, onUnauthorized } = connection
    const api = createGatewayApi(serverUrl, bearerToken, signal ?? new AbortController().signal, onUnauthorized).apps
    setBusy(true)
    setFailure(false)
    try {
      await operation(api)
      retry()
    } catch { setFailure(true) }
    finally { setBusy(false) }
  }

  return {
    data, error, retry, busy, failure,
    setEnabled: (id: string, enabled: boolean) => apply((api) => api.serverEnabled(id, enabled)),
    grant: (id: string, changes: AppGrants) => apply((api) => api.serverGrants(id, changes)),
  }
}

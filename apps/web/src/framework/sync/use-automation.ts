import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'
import { InvalidateSync } from './invalidate-sync.ts'

type GatewayApi = ReturnType<typeof createGatewayApi>

export function useAutomationResource<Data>(
  { serverUrl, bearerToken, onUnauthorized }: ScopedConnection,
  revision: number,
  load: (api: GatewayApi) => Promise<Data>,
) {
  const { locale } = useI18n()
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const sync = useRef<InvalidateSync | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const api = createGatewayApi(serverUrl, bearerToken, signal, onUnauthorized)
    sync.current = new InvalidateSync(async () => {
      const value = await load(api)
      if (signal.aborted) return
      setData(value)
      setError(false)
    }, signal, () => setError(true))
    return () => controller.abort()
  }, [serverUrl, bearerToken, onUnauthorized, load, locale])

  useEffect(() => { sync.current?.invalidate() }, [serverUrl, bearerToken, onUnauthorized, load, revision, refresh, locale])

  return { data, error, retry: () => setRefresh((count) => count + 1) }
}

export const loadReminders = (api: GatewayApi) => api.reminders()
export const loadRoutines = (api: GatewayApi) => api.automation.routines()
export const loadHeartbeat = (api: GatewayApi) => api.automation.heartbeat()

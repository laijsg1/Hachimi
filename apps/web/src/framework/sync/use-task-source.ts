import { useEffect, useState } from 'react'
import type { TaskSource } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'

export function useTaskSource({ serverUrl, bearerToken, onUnauthorized }: ScopedConnection, sessionId?: string) {
  const [loaded, setLoaded] = useState<{ sessionId: string; source: TaskSource }>()
  useEffect(() => {
    if (!sessionId) return
    const controller = new AbortController()
    const api = createGatewayApi(serverUrl, bearerToken, controller.signal, onUnauthorized)
    void api.threadSource(sessionId).then((source) => {
      if (!controller.signal.aborted) setLoaded({ sessionId, source })
    }).catch(() => undefined)
    return () => controller.abort()
  }, [sessionId, serverUrl, bearerToken, onUnauthorized])
  return loaded?.sessionId === sessionId ? loaded?.source : undefined
}

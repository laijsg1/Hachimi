import { useEffect, useRef, useState } from 'react'
import type { Connection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'
import { useAutomationResource } from './use-automation.ts'

const loadAmbient = (api: GatewayApi) => api.automation.ambient()

export function useAmbient(connection: Connection, revision: number) {
  const resource = useAutomationResource(connection, revision, loadAmbient)
  const { serverUrl, bearerToken } = connection
  const request = useRef<AbortController>(null)
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    return () => controller.abort()
  }, [serverUrl, bearerToken])

  async function run(action: (api: GatewayApi['automation']) => Promise<void>) {
    const controller = request.current
    if (busy || !controller || controller.signal.aborted) return
    setBusy(true)
    setConflict(false)
    try {
      await action(createGatewayApi(serverUrl, bearerToken, controller.signal).automation)
    } catch {
      if (!controller.signal.aborted) setConflict(true)
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false)
        resource.retry()
      }
    }
  }

  return { ...resource, busy, conflict, run }
}

import { useEffect, useRef, useState } from 'react'
import type { CreateRoutine, RoutinePreviewResponse, UpdateRoutine } from '@hachimi/protocol'
import type { Connection } from '../storage.ts'
import { createGatewayApi, GatewayError } from './gateway-api.ts'
import { InvalidateSync } from './invalidate-sync.ts'

type AutomationApi = ReturnType<typeof createGatewayApi>['automation']

function useResource<Data>({ serverUrl, bearerToken }: Connection, revision: number, load: (api: AutomationApi) => Promise<Data>) {
  const [data, setData] = useState<Data | null>(null)
  const [loadError, setLoadError] = useState('')
  const [mutationError, setMutationError] = useState('')
  const [pending, setPending] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const retry = () => setRefresh((count) => count + 1)
  const sync = useRef<InvalidateSync | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const api = createGatewayApi(serverUrl, bearerToken, signal).automation
    sync.current = new InvalidateSync(async () => {
      const value = await load(api)
      if (signal.aborted) return
      setData(value)
      setLoadError('')
    }, signal, () => setLoadError('无法读取自动化状态'))
    return () => controller.abort()
  }, [serverUrl, bearerToken, load])

  useEffect(() => { sync.current?.invalidate() }, [serverUrl, bearerToken, load, revision, refresh])

  async function mutate(action: (api: AutomationApi) => Promise<unknown>) {
    setPending(true)
    setMutationError('')
    try {
      await action(createGatewayApi(serverUrl, bearerToken, AbortSignal.timeout(10_000)).automation)
      retry()
      return true
    } catch (error) {
      setMutationError(error instanceof GatewayError && error.code ? error.code : '无法保存自动化设置')
      return false
    } finally { setPending(false) }
  }

  return { data, loadError, mutationError, pending, retry, mutate }
}

const loadRoutines = (api: AutomationApi) => api.routines()
const loadHeartbeat = (api: AutomationApi) => api.heartbeat()

export function useRoutines(connection: Connection, revision: number) {
  const resource = useResource(connection, revision, loadRoutines)
  const keys = useRef(new Map<string, string>())
  return {
    ...resource,
    create: (input: CreateRoutine) => resource.mutate((api) => api.create(input)),
    update: (id: string, input: UpdateRoutine) => resource.mutate((api) => api.update(id, input)),
    remove: (id: string) => resource.mutate((api) => api.remove(id)),
    runNow: (id: string) => resource.mutate(async (api) => {
      const idempotencyKey = keys.current.get(id) ?? crypto.randomUUID()
      keys.current.set(id, idempotencyKey)
      await api.runNow(id, { idempotencyKey })
      keys.current.delete(id)
    }),
  }
}

export function useHeartbeat(connection: Connection, revision: number) {
  const resource = useResource(connection, revision, loadHeartbeat)
  return { ...resource, toggle: (userEnabled: boolean) => resource.mutate((api) => api.patchHeartbeat({ userEnabled })) }
}

export function useRoutinePreview({ serverUrl, bearerToken }: Connection, expression: string, timeZone: string) {
  const key = JSON.stringify([expression, timeZone])
  const [result, setResult] = useState<{ key: string; data?: RoutinePreviewResponse; error?: string }>()
  useEffect(() => {
    if (!expression.trim() || !timeZone.trim()) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const api = createGatewayApi(serverUrl, bearerToken, controller.signal).automation
      void api.preview({ expression, timeZone }).then((data) => {
        if (!controller.signal.aborted) setResult({ key, data })
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) setResult({
          key, error: error instanceof GatewayError && error.status === 400
            ? '请检查 Cron 表达式与 IANA 时区' : '无法获取调度预览',
        })
      })
    }, 200)
    return () => { clearTimeout(timer); controller.abort() }
  }, [serverUrl, bearerToken, key, expression, timeZone])
  return result?.key === key ? result : undefined
}

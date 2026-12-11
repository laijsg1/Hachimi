import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { TurnV2 } from '@hachimi/protocol'
import { taskPageSize } from './gateway-api.ts'
import { InvalidateSync } from './invalidate-sync.ts'
import { conversationActions, useConversation } from './use-conversation.ts'

export function useTaskPage(sessionId?: string, enabled = true) {
  const gateway = useConversation()
  const { gatewayVersion } = gateway
  const session = sessionId ? gateway.threadViews.find((entry) => entry.sessionId === sessionId)?.view : gateway
  const taskRevision = session?.taskRevision
  const [page, setPage] = useState(0)
  const [result, setResult] = useState<{
    gatewayVersion: number
    sessionId?: string
    offset: number
    tasks: TurnV2[]
    total: number
    running: boolean
  }>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const syncRef = useRef<InvalidateSync | null>(null)
  const latestTriggerRef = useRef({ taskRevision, retry })
  const lastTriggerRef = useRef({ taskRevision, retry })

  useLayoutEffect(() => {
    latestTriggerRef.current = { taskRevision, retry }
  }, [taskRevision, retry])
  const connected = enabled && gateway.status === 'connected' && session?.status === 'connected'
  const summary = result?.gatewayVersion === gatewayVersion && result?.sessionId === sessionId ? result : undefined
  const lastPage = Math.max(0, Math.ceil((summary?.total ?? 0) / taskPageSize) - 1)
  const currentPage = Math.min(page, lastPage)
  const offset = currentPage * taskPageSize
  const reset = useCallback(() => setPage(0), [])
  const refresh = useCallback(() => {
    syncRef.current?.invalidate()
  }, [])

  useEffect(() => {
    if (!connected) {
      syncRef.current = null
      return
    }
    const controller = new AbortController()
    const sync = new InvalidateSync(async () => {
      const response = await conversationActions.taskPage(gatewayVersion, offset, controller.signal, sessionId)
      if (controller.signal.aborted) return
      setResult({ gatewayVersion, sessionId, offset, ...response })
      setPage((value) => Math.min(value, Math.max(0, Math.ceil(response.total / taskPageSize) - 1)))
      setError(false)
    }, controller.signal, () => {
      if (!controller.signal.aborted) setError(true)
    })
    syncRef.current = sync
    lastTriggerRef.current = latestTriggerRef.current
    sync.invalidate()
    return () => {
      syncRef.current = null
      controller.abort()
    }
  }, [connected, gatewayVersion, offset, sessionId])

  useEffect(() => {
    if (!connected) return
    if (lastTriggerRef.current.taskRevision === taskRevision && lastTriggerRef.current.retry === retry) return
    lastTriggerRef.current = { taskRevision, retry }
    syncRef.current?.invalidate()
  }, [connected, taskRevision, retry])

  return {
    tasks: summary?.offset === offset ? summary.tasks : null,
    total: summary?.total ?? 0,
    running: summary?.running ?? false,
    connected, error, currentPage, lastPage,
    previous: () => setPage(currentPage - 1),
    next: () => setPage(currentPage + 1),
    reset,
    refresh,
    retry: () => { setError(false); setRetry((value) => value + 1) },
  }
}

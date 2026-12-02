import { useCallback, useEffect, useState } from 'react'
import type { TurnV2 } from '@hachimi/protocol'
import { taskPageSize } from './gateway-api.ts'
import { conversationActions, useConversation } from './use-conversation.ts'

export function useTaskPage(sessionId?: string, enabled = true) {
  const gateway = useConversation()
  const { gatewayVersion } = gateway
  const session = sessionId ? gateway.threadViews.find((entry) => entry.sessionId === sessionId)?.view : gateway
  const taskRevision = session?.taskRevision
  const [page, setPage] = useState(0)
  const [result, setResult] = useState<{ sessionId?: string; offset: number; tasks: TurnV2[]; total: number; running: boolean }>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const connected = enabled && gateway.status === 'connected' && session?.status === 'connected'
  const summary = result?.sessionId === sessionId ? result : undefined
  const lastPage = Math.max(0, Math.ceil((summary?.total ?? 0) / taskPageSize) - 1)
  const currentPage = Math.min(page, lastPage)
  const offset = currentPage * taskPageSize
  const reset = useCallback(() => setPage(0), [])

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    void conversationActions.taskPage(gatewayVersion, offset, controller.signal, sessionId).then((response) => {
      if (controller.signal.aborted) return
      setResult({ sessionId, offset, ...response })
      setPage((value) => Math.min(value, Math.max(0, Math.ceil(response.total / taskPageSize) - 1)))
      setError(false)
    }).catch(() => {
      if (!controller.signal.aborted) setError(true)
    })
    return () => controller.abort()
  }, [connected, gatewayVersion, offset, taskRevision, retry, sessionId])

  return {
    tasks: summary?.offset === offset ? summary.tasks : null,
    total: summary?.total ?? 0,
    running: summary?.running ?? false,
    connected, error, currentPage, lastPage,
    previous: () => setPage(currentPage - 1),
    next: () => setPage(currentPage + 1),
    reset,
    retry: () => { setError(false); setRetry((value) => value + 1) },
  }
}

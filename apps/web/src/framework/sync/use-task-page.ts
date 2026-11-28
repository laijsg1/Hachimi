import { useEffect, useState } from 'react'
import { isActiveTurn } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import { taskPageSize } from './gateway-api.ts'
import { conversationActions, useConversation } from './use-conversation.ts'

export function useTaskPage(sessionId?: string) {
  const gateway = useConversation()
  const { gatewayVersion } = gateway
  const session = sessionId ? gateway.threadViews.find((entry) => entry.sessionId === sessionId)?.view : gateway
  const { taskRevision, activeTasksTotal, status } = session ?? gateway
  const [page, setPage] = useState(0)
  const [result, setResult] = useState<{ offset: number; tasks: TurnV2[] }>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const connected = status === 'connected'
  const lastPage = Math.max(0, Math.ceil(activeTasksTotal / taskPageSize) - 1)
  const currentPage = Math.min(page, lastPage)
  const offset = currentPage * taskPageSize

  useEffect(() => {
    if (!connected) return
    const controller = new AbortController()
    void conversationActions.taskPage(gatewayVersion, offset, controller.signal, sessionId).then(({ tasks }) => {
      if (controller.signal.aborted) return
      setResult({ offset, tasks: tasks.filter((task) => isActiveTurn(task.executionStatus)) })
      setError(false)
    }).catch(() => {
      if (!controller.signal.aborted) setError(true)
    })
    return () => controller.abort()
  }, [connected, gatewayVersion, offset, taskRevision, retry, sessionId])

  return {
    tasks: result?.offset === offset ? result.tasks : null,
    connected, error, currentPage, lastPage,
    previous: () => setPage(currentPage - 1),
    next: () => setPage(currentPage + 1),
    retry: () => { setError(false); setRetry((value) => value + 1) },
  }
}

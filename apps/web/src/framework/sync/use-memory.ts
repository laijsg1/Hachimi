import { useEffect, useState } from 'react'
import { conversationActions, useConversation } from './use-conversation.ts'

export function useMemory() {
  const { status, gatewayVersion, memory, memoryRevision } = useConversation()
  const [error, setError] = useState('')
  const [forgetting, setForgetting] = useState<string>()
  const [forgetError, setForgetError] = useState('')
  const [retry, setRetry] = useState(0)
  const connected = status === 'connected'
  const needsLoad = !memory || memory.revision < memoryRevision

  useEffect(() => {
    if (!connected || !needsLoad) return
    const request = new AbortController()
    void conversationActions.loadMemory(gatewayVersion, request.signal).then(() => {
      if (!request.signal.aborted) setError('')
    }).catch(() => {
      if (!request.signal.aborted) setError('无法读取记忆，请重试')
    })
    return () => request.abort()
  }, [connected, gatewayVersion, memoryRevision, needsLoad, retry])

  return {
    items: memory?.items, connected, error: needsLoad ? error : '',
    forgetting, forgetError,
    async forget(id: string) {
      if (forgetting || !connected) return
      setForgetting(id)
      setForgetError('')
      try { await conversationActions.forgetMemory(gatewayVersion, id) }
      catch { setForgetError('无法忘掉这条记忆，请重试') }
      finally { setForgetting(undefined) }
    },
    retry() { setError(''); setRetry((value) => value + 1) },
  }
}

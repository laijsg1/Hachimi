import { useEffect, useState } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { conversationActions, useConversation } from './use-conversation.ts'

export function useMemory() {
  const { t } = useI18n()
  const { status, gatewayVersion, memory, memoryRevision } = useConversation()
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null)
  const [forgetting, setForgetting] = useState<string>()
  const [forgetErrorKey, setForgetErrorKey] = useState<MessageKey | null>(null)
  const [consolidating, setConsolidating] = useState(false)
  const [consolidateNotice, setConsolidateNotice] = useState<MessageKey | null>(null)
  const [retry, setRetry] = useState(0)
  const connected = status === 'connected'
  const needsLoad = !memory || memory.revision < memoryRevision

  useEffect(() => {
    if (!connected || !needsLoad) return
    const request = new AbortController()
    void conversationActions.loadMemory(gatewayVersion, request.signal).then(() => {
      if (!request.signal.aborted) setErrorKey(null)
    }).catch(() => {
      if (!request.signal.aborted) setErrorKey('memory.loadFailed')
    })
    return () => request.abort()
  }, [connected, gatewayVersion, memoryRevision, needsLoad, retry])

  return {
    items: memory?.items,
    budgets: memory?.budgets,
    lastDreamAtMs: memory?.lastDreamAtMs,
    consolidating,
    consolidateNotice: consolidateNotice && t(consolidateNotice),
    async consolidate() {
      if (consolidating || !connected) return
      setConsolidating(true)
      setConsolidateNotice(null)
      try {
        const completed = await conversationActions.consolidateMemory(gatewayVersion)
        if (!completed) setConsolidateNotice('memory.consolidateDeferred')
      } catch { setConsolidateNotice('memory.consolidateFailed') }
      finally { setConsolidating(false) }
    },
    connected,
    error: needsLoad && errorKey ? t(errorKey) : '',
    forgetting,
    forgetError: forgetErrorKey ? t(forgetErrorKey) : '',
    async forget(id: string) {
      if (forgetting || !connected) return
      setForgetting(id)
      setForgetErrorKey(null)
      try { await conversationActions.forgetMemory(gatewayVersion, id) }
      catch { setForgetErrorKey('memory.forgetFailed') }
      finally { setForgetting(undefined) }
    },
    retry() { setErrorKey(null); setRetry((value) => value + 1) },
  }
}

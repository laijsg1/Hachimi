import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { conversationActions, useConversation } from './use-conversation.ts'

export function useMemory() {
  const { t } = useI18n()
  const { status, gatewayVersion, capabilities, memory, memoryRevision } = useConversation()
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null)
  const [forgetting, setForgetting] = useState<string>()
  const [forgetErrorKey, setForgetErrorKey] = useState<MessageKey | null>(null)
  const [retry, setRetry] = useState(0)
  const connected = status === 'connected'
  const canConsolidate = capabilities?.memoryConsolidationEnabled ?? true
  const consolidationScope = `${gatewayVersion}:${canConsolidate ? '1' : '0'}`
  const [consolidateState, setConsolidateState] = useState<{
    scope: string
    busy: boolean
    notice: MessageKey | null
  }>({ scope: consolidationScope, busy: false, notice: null })
  const requestIdRef = useRef(0)
  const needsLoad = !memory || memory.revision < memoryRevision

  useEffect(() => {
    requestIdRef.current += 1
    return () => {
      requestIdRef.current += 1
      setConsolidateState((prev) => (prev.scope === consolidationScope ? { scope: '', busy: false, notice: null } : prev))
    }
  }, [consolidationScope])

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

  const activeConsolidation = consolidateState.scope === consolidationScope ? consolidateState : null
  const consolidating = activeConsolidation?.busy ?? false
  const consolidateNotice = canConsolidate ? activeConsolidation?.notice ?? null : null

  return {
    items: memory?.items,
    budgets: memory?.budgets,
    lastDreamAtMs: memory?.lastDreamAtMs,
    canConsolidate,
    consolidating,
    consolidateNotice: consolidateNotice && t(consolidateNotice),
    async consolidate() {
      if (consolidating || !connected || !canConsolidate) return
      const scope = consolidationScope
      const requestId = ++requestIdRef.current
      setConsolidateState({ scope, busy: true, notice: null })
      try {
        const completed = await conversationActions.consolidateMemory(gatewayVersion)
        if (requestIdRef.current !== requestId) return
        setConsolidateState({ scope, busy: false, notice: completed ? null : 'memory.consolidateDeferred' })
      } catch {
        if (requestIdRef.current !== requestId) return
        setConsolidateState({ scope, busy: false, notice: 'memory.consolidateFailed' })
      }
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

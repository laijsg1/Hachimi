import { useEffect, useRef, useState } from 'react'
import type { MemoryKey } from '@hachimi/protocol'
import { GatewayError } from './gateway-api.ts'
import { conversationActions, useConversation } from './use-conversation.ts'

type Draft = { content: string; expectedRevision: number }

export function useMemory(key: MemoryKey) {
  const { status, gatewayVersion, memory, memoryRevision } = useConversation()
  const connected = status === 'connected'
  const doc = memory?.docs.find((doc) => doc.key === key)
  const [drafts, setDrafts] = useState<Partial<Record<MemoryKey, Draft>>>({})
  const [conflicts, setConflicts] = useState<Partial<Record<MemoryKey, boolean>>>({})
  const [savedRevisions, setSavedRevisions] = useState<Partial<Record<MemoryKey, number>>>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  const lifetime = useRef<AbortController>(null)
  const draft = drafts[key]
  const stale = Boolean(conflicts[key] || (draft && doc && doc.revision !== draft.expectedRevision))
  const needsLoad = !memory || memory.revision < memoryRevision

  useEffect(() => {
    const life = new AbortController()
    lifetime.current = life
    return () => life.abort()
  }, [gatewayVersion])

  useEffect(() => {
    if (!connected || (!needsLoad && !retry)) return
    const request = new AbortController()
    void conversationActions.loadMemory(gatewayVersion, request.signal).catch(() => {
      if (!request.signal.aborted) setError('无法读取记忆，请重试')
    })
    return () => request.abort()
  }, [connected, gatewayVersion, needsLoad, retry])

  function clearEdits() {
    setDrafts((previous) => ({ ...previous, [key]: undefined }))
    setConflicts((previous) => ({ ...previous, [key]: false }))
  }

  async function save() {
    const signal = lifetime.current?.signal
    if (!signal || !draft || busy || !connected) return
    setBusy(true)
    setError('')
    try {
      const saved = await conversationActions.saveMemory(gatewayVersion, key, draft, signal)
      if (!signal.aborted) {
        const revision = saved.docs.find((doc) => doc.key === key)?.revision
        setSavedRevisions((previous) => ({ ...previous, [key]: revision }))
        clearEdits()
      }
    } catch (failure) {
      if (signal.aborted) return
      if (failure instanceof GatewayError && failure.status === 409) {
        setConflicts((previous) => ({ ...previous, [key]: true }))
      } else setError('无法保存记忆，请重试')
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  async function reload() {
    const signal = lifetime.current?.signal
    if (!signal || busy || !connected) return
    setBusy(true)
    setError('')
    try {
      await conversationActions.loadMemory(gatewayVersion, signal)
      if (!signal.aborted) clearEdits()
    } catch {
      if (!signal.aborted) setError('无法重新读取记忆，请重试')
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  return {
    doc, stale, busy, connected, error,
    saved: Boolean(doc && !draft && savedRevisions[key] === doc.revision),
    content: draft?.content ?? doc?.content ?? '',
    dirty: Boolean(draft && (stale || draft.content !== doc?.content)),
    edit(content: string) {
      if (!doc) return
      setSavedRevisions((previous) => ({ ...previous, [key]: undefined }))
      setDrafts((previous) => ({
        ...previous, [key]: { content, expectedRevision: previous[key]?.expectedRevision ?? doc.revision },
      }))
    },
    save, reload,
    retry() { setError(''); setRetry((value) => value + 1) },
  }
}

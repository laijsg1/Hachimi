import { useEffect, useRef, useState } from 'react'
import type { Attachment } from '@hachimi/protocol'
import { conversationActions } from './use-conversation.ts'

export function useDownload(version: number) {
  const life = useRef<AbortController>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    life.current = controller
    return () => controller.abort()
  }, [version])

  async function download({ url: path, name }: Attachment) {
    const signal = life.current?.signal
    if (!signal) return
    setError('')
    try {
      const blob = await conversationActions.attachment(version, path, signal)
      if (signal.aborted) return
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      function revoke() { URL.revokeObjectURL(url) }
      signal.addEventListener('abort', revoke, { once: true })
      requestAnimationFrame(() => {
        signal.removeEventListener('abort', revoke)
        if (!signal.aborted) revoke()
      })
    } catch {
      if (!signal.aborted) setError('无法下载附件，请重试')
    }
  }

  return { download, error }
}

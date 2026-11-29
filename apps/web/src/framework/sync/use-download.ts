import { useEffect, useRef, useState } from 'react'
import type { Attachment } from '@hachimi/protocol'
import { isDesktopRuntime, saveDownloadFile } from '../native/desktop-runtime.ts'
import { isIos } from '../native/platform.ts'
import { conversationActions } from './use-conversation.ts'

async function blobToBase64(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

export async function deliverDownload(blob: Blob, name: string, signal: AbortSignal): Promise<string | null> {
  if (isDesktopRuntime()) {
    const bytesBase64 = await blobToBase64(blob)
    if (signal.aborted) return null
    const savedPath = await saveDownloadFile(name, bytesBase64)
    if (savedPath !== null) return savedPath
  }
  if (isIos() && navigator.canShare && navigator.share) {
    const files = [new File([blob], name, { type: blob.type })]
    if (navigator.canShare({ files })) {
      try { await navigator.share({ files }); return null }
      catch (error) { if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return null }
    }
  }
  const url = URL.createObjectURL(blob)
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  try { link.click() } finally { link.remove() }
  return null
}

export function useDownload(version: number) {
  const life = useRef<AbortController>(null)
  const [error, setError] = useState('')
  const [savedMessage, setSavedMessage] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    life.current = controller
    return () => controller.abort()
  }, [version])

  useEffect(() => {
    if (!savedMessage) return
    const timer = setTimeout(() => setSavedMessage(''), 4000)
    return () => clearTimeout(timer)
  }, [savedMessage])

  async function download({ url: path, name }: Attachment) {
    const signal = life.current?.signal
    if (!signal) return
    setError('')
    setSavedMessage('')
    try {
      const blob = await conversationActions.attachment(version, path, signal)
      if (signal.aborted) return
      const savedPath = await deliverDownload(blob, name, signal)
      if (!signal.aborted && savedPath !== null) {
        const fileName = savedPath.split(/[/\\]/u).filter(Boolean).at(-1) || name
        setSavedMessage('已保存至下载目录：' + fileName)
      }
    } catch {
      if (!signal.aborted) setError('无法下载附件，请重试')
    }
  }

  return { download, error, savedMessage }
}

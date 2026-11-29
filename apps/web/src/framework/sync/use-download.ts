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

export async function deliverDownload(blob: Blob, name: string, signal: AbortSignal) {
  if (isDesktopRuntime()) {
    const bytesBase64 = await blobToBase64(blob)
    if (signal.aborted) return
    if (await saveDownloadFile(name, bytesBase64) !== null) return
  }
  if (isIos() && navigator.canShare && navigator.share) {
    const files = [new File([blob], name, { type: blob.type })]
    if (navigator.canShare({ files })) {
      try { await navigator.share({ files }); return }
      catch (error) { if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return }
    }
  }
  const url = URL.createObjectURL(blob)
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  try { link.click() } finally { link.remove() }
}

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
      await deliverDownload(blob, name, signal)
    } catch {
      if (!signal.aborted) setError('无法下载附件，请重试')
    }
  }

  return { download, error }
}

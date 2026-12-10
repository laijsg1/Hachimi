import { useCallback, useEffect, useRef, useState } from 'react'
import type { Attachment } from '@hachimi/protocol'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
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
  const { t } = useI18n()
  const life = useRef<AbortController>(null)
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null)
  const [savedFileName, setSavedFileName] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    life.current = controller
    return () => controller.abort()
  }, [version])

  useEffect(() => {
    if (!savedFileName) return
    const timer = setTimeout(() => setSavedFileName(''), 4000)
    return () => clearTimeout(timer)
  }, [savedFileName])

  const download = useCallback(async ({ url: path, name }: Attachment) => {
    const signal = life.current?.signal
    if (!signal) return
    setErrorKey(null)
    setSavedFileName('')
    try {
      const blob = await conversationActions.attachment(version, path, signal)
      if (signal.aborted) return
      const savedPath = await deliverDownload(blob, name, signal)
      if (!signal.aborted && savedPath !== null) {
        const fileName = savedPath.split(/[/\\]/u).filter(Boolean).at(-1) || name
        setSavedFileName(fileName)
      }
    } catch {
      if (!signal.aborted) setErrorKey('errors.download.failed')
    }
  }, [version])

  return {
    download,
    error: errorKey ? t(errorKey) : '',
    savedMessage: savedFileName ? t('errors.download.saved', { fileName: savedFileName }) : '',
  }
}

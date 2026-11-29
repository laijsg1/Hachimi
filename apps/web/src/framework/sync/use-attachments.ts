import { useEffect, useRef, useState } from 'react'
import type { Attachment } from '@hachimi/protocol'
import { canPreviewImage, isImageType, normalizeMediaType, prepareAttachment, uploadType } from '../components/attachment-files.ts'
import { GatewayError } from './gateway-api.ts'
import { conversationActions } from './use-conversation.ts'

type Slot = { id: string; file: File; attachment?: Attachment; error?: string }
const maxAttachments = 3
const maxPreviewCacheEntries = 24
const previewMaxRetries = 2
const previewCache = new Map<string, Blob>()

function cacheKey(version: number, key: string) {
  return `${version}:${key}`
}

export function normalizePreviewBlob(blob: Blob, fallbackMediaType: string): Blob {
  const normalized = normalizeMediaType(blob.type)
  const fallback = normalizeMediaType(fallbackMediaType)
  if (!normalized) return fallback ? new Blob([blob], { type: fallback }) : blob
  if (normalized !== blob.type) return new Blob([blob], { type: normalized })
  return blob
}

export function getCachedPreview(version: number, attachment: Pick<Attachment, 'id' | 'url'>): Blob | undefined {
  for (const candidate of [attachment.url, attachment.id]) {
    if (!candidate) continue
    const key = cacheKey(version, candidate)
    const hit = previewCache.get(key)
    if (hit) {
      previewCache.delete(key)
      previewCache.set(key, hit)
      return hit
    }
  }
  return undefined
}

export function setCachedPreview(version: number, attachment: Pick<Attachment, 'id' | 'url' | 'mediaType'>, blob: Blob) {
  const key = cacheKey(version, attachment.url || attachment.id)
  const normalized = normalizePreviewBlob(blob, attachment.mediaType)
  previewCache.delete(key)
  while (previewCache.size >= maxPreviewCacheEntries) {
    const oldest = previewCache.keys().next().value
    if (oldest === undefined) break
    previewCache.delete(oldest)
  }
  previewCache.set(key, normalized)
  return normalized
}

export function clearPreviewCache() {
  previewCache.clear()
}

function isTransientPreviewError(error: unknown) {
  if (!(error instanceof GatewayError)) return true
  return error.status >= 500 || error.status === 408 || error.status === 429
}

function waitAbortable(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new DOMException('请求已取消', 'AbortError')); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('请求已取消', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchPreviewWithRetry(version: number, path: string, signal: AbortSignal): Promise<Blob> {
  let attempt = 0
  for (;;) {
    try {
      return await conversationActions.attachment(version, path, signal, true)
    } catch (error) {
      if (signal.aborted || attempt >= previewMaxRetries || !isTransientPreviewError(error)) throw error
      attempt++
      await waitAbortable(400 * attempt, signal)
    }
  }
}

function uploadError(error: unknown) {
  if (error instanceof GatewayError) {
    if (error.status === 413) return '文件大小或图片尺寸超限'
    if (error.status === 415) return '请选择受支持的图片、PDF 或 UTF-8 文本'
    if (error.status === 429 || error.status === 507) return '附件上传额度已满，请稍后重试'
  }
  return '上传失败，请移除此文件后重试'
}

export function useAttachmentDraft(version: number) {
  const [slots, setSlots] = useState<Slot[]>([])
  const current = useRef(new Map<string, { slot: Slot; request: AbortController }>())
  const [error, setError] = useState('')
  const refresh = () => setSlots([...current.current.values()].map(({ slot }) => slot))

  useEffect(() => {
    const items = current.current
    return () => {
      for (const { request } of items.values()) request.abort()
      items.clear()
    }
  }, [version])

  function remove(id: string) {
    current.current.get(id)?.request.abort()
    current.current.delete(id)
    setError('')
    refresh()
  }

  function add(files: readonly File[]) {
    if (!files.length) return
    const remaining = maxAttachments - current.current.size
    setError(files.length > remaining ? '每条消息最多添加 3 个附件' : '')
    for (const file of files.slice(0, remaining)) {
      const id = crypto.randomUUID()
      const request = new AbortController()
      const item: { slot: Slot; request: AbortController } = { slot: { id, file }, request }
      current.current.set(id, item)
      void prepareAttachment(file, request.signal).then(async (prepared) => {
        request.signal.throwIfAborted()
        const attachment = await conversationActions.upload(version, prepared, request.signal)
        if (request.signal.aborted) return
        if (isImageType(attachment.mediaType)) setCachedPreview(version, attachment, prepared)
        item.slot = { id, file: prepared, attachment }
        refresh()
      }).catch((failure: unknown) => {
        if (request.signal.aborted) return
        item.slot = { id, file, error: failure instanceof Error && failure.message === '文件大小超限' ? failure.message : uploadError(failure) }
        refresh()
      })
    }
    refresh()
  }

  return { slots, add, remove, error }
}

export function useLocalPreview(file: File) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    const type = uploadType(file)
    if (!isImageType(type)) return
    if (type !== 'image/heic') {
      const value = URL.createObjectURL(file)
      setUrl(value)
      return () => URL.revokeObjectURL(value)
    }
    const controller = new AbortController()
    let value: string | undefined
    void canPreviewImage(new File([file], file.name, { type }), controller.signal).then((ok) => {
      if (controller.signal.aborted || !ok) return
      value = URL.createObjectURL(file)
      setUrl(value)
    })
    return () => {
      controller.abort()
      if (value) URL.revokeObjectURL(value)
      setUrl('')
    }
  }, [file])
  return url
}

export function useAttachmentPreview(version: number, attachment: Attachment, pinned = false) {
  const host = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [loading, setLoading] = useState(false)
  const [preview, setPreview] = useState<{ url: string; path: string; version: number } | null>(null)
  const { id, mediaType, url: path } = attachment
  const image = isImageType(mediaType)

  useEffect(() => {
    if (!host.current || !image) return
    const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)), { rootMargin: '160px' })
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [image])

  const show = visible || pinned

  useEffect(() => {
    if (!show || !image) return
    const controller = new AbortController()
    let objectUrl: string | undefined
    const cached = getCachedPreview(version, { id, url: path })
    if (cached && normalizeMediaType(cached.type) !== 'image/heic') {
      objectUrl = URL.createObjectURL(cached)
      setPreview({ url: objectUrl, path, version })
      setLoading(false)
      return () => {
        controller.abort()
        if (objectUrl) URL.revokeObjectURL(objectUrl)
        setPreview(null)
      }
    }
    setLoading(true)
    const load = cached ? Promise.resolve(cached) : fetchPreviewWithRetry(version, path, controller.signal)
    void load.then(async (blob) => {
      if (controller.signal.aborted) return
      const normalized = setCachedPreview(version, { id, url: path, mediaType }, blob)
      if (!await canPreviewImage(normalized, controller.signal)) return
      if (controller.signal.aborted) return
      objectUrl = URL.createObjectURL(normalized)
      setPreview({ url: objectUrl, path, version })
    }).catch(() => undefined).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      setPreview(null)
      setLoading(false)
    }
  }, [show, image, version, id, path, mediaType])

  const url = show && preview?.path === path && preview.version === version ? preview.url : ''
  return { host, url, loading: image && loading && !url }
}

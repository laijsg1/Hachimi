import { useEffect, useRef, useState } from 'react'
import type { Attachment } from '@hachimi/protocol'
import { AttachmentError, canPreviewImage, isImageType, isPreviewableImageType, normalizeMediaType, prepareAttachment, uploadType } from '../components/attachment-files.ts'
import { t, useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { GatewayError } from './gateway-api.ts'
import { conversationActions } from './use-conversation.ts'

type Slot = { id: string; file: File; attachment?: Attachment; errorKey?: MessageKey }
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
    if (signal.aborted) { reject(signal.reason ?? new DOMException(t('errors.requestAborted'), 'AbortError')); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException(t('errors.requestAborted'), 'AbortError'))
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

function uploadErrorKey(error: unknown): MessageKey {
  if (error instanceof GatewayError) {
    if (error.status === 413) return 'errors.attachment.tooLarge'
    if (error.status === 415) return 'errors.attachment.unsupportedType'
    if (error.status === 429 || error.status === 507) return 'errors.attachment.quotaExceeded'
  }
  return 'errors.attachment.uploadFailed'
}

export function useAttachmentDraft(version: number) {
  const { t: translate } = useI18n()
  const [slots, setSlots] = useState<Slot[]>([])
  const current = useRef(new Map<string, { slot: Slot; request: AbortController }>())
  const [errorKey, setErrorKey] = useState<MessageKey | null>(null)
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
    setErrorKey(null)
    refresh()
  }

  function add(files: readonly File[]) {
    if (!files.length) return
    const remaining = maxAttachments - current.current.size
    setErrorKey(files.length > remaining ? 'errors.attachment.limitExceeded' : null)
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
        item.slot = {
          id,
          file,
          errorKey: failure instanceof AttachmentError && failure.code === 'file_too_large'
            ? 'errors.fileTooLarge'
            : uploadErrorKey(failure),
        }
        refresh()
      })
    }
    refresh()
  }

  return {
    slots: slots.map(({ errorKey: slotErrorKey, ...rest }) => ({
      ...rest,
      ...(slotErrorKey ? { error: translate(slotErrorKey) } : {}),
    })),
    add,
    remove,
    error: errorKey ? translate(errorKey) : '',
  }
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
  const [failed, setFailed] = useState(false)
  const [preview, setPreview] = useState<{ url: string; path: string; version: number } | null>(null)
  const { id, mediaType, url: path } = attachment
  const image = isPreviewableImageType(mediaType)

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
      setFailed(false)
      return () => {
        controller.abort()
        if (objectUrl) URL.revokeObjectURL(objectUrl)
        setPreview(null)
      }
    }
    setLoading(true)
    setFailed(false)
    const load = cached ? Promise.resolve(cached) : fetchPreviewWithRetry(version, path, controller.signal)
    void load.then(async (blob) => {
      if (controller.signal.aborted) return
      const normalized = normalizePreviewBlob(blob, mediaType)
      if (!await canPreviewImage(normalized, controller.signal)) {
        if (!controller.signal.aborted) setFailed(true)
        return
      }
      if (controller.signal.aborted) return
      setCachedPreview(version, { id, url: path, mediaType }, normalized)
      objectUrl = URL.createObjectURL(normalized)
      setPreview({ url: objectUrl, path, version })
      setFailed(false)
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      setPreview(null)
      setLoading(false)
      setFailed(false)
    }
  }, [show, image, version, id, path, mediaType])

  const url = show && preview?.path === path && preview.version === version ? preview.url : ''
  return { host, url, loading: image && loading && !url, failed: image && show && failed && !url }
}

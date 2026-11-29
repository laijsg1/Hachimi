import { useEffect, useRef, useState } from 'react'
import type { Attachment } from '@hachimi/protocol'
import { canPreviewImage, isImageType, prepareAttachment, uploadType } from '../components/attachment-files.ts'
import { GatewayError } from './gateway-api.ts'
import { conversationActions } from './use-conversation.ts'

type Slot = { id: string; file: File; attachment?: Attachment; error?: string }
const maxAttachments = 3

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
  const [preview, setPreview] = useState<{ url: string; path: string; version: number } | null>(null)
  const { mediaType, url: path } = attachment

  useEffect(() => {
    if (!host.current || !isImageType(mediaType)) return
    const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)), { rootMargin: '160px' })
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [mediaType])

  const show = visible || pinned

  useEffect(() => {
    if (!show) return
    const controller = new AbortController()
    let url: string | undefined
    void Promise.resolve().then(() => conversationActions.attachment(version, path, controller.signal, true)).then(async (blob) => {
      if (controller.signal.aborted) return
      if (!await canPreviewImage(blob, controller.signal)) return
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setPreview({ url, path, version })
    }).catch(() => undefined)
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
      setPreview(null)
    }
  }, [show, version, path])

  return { host, url: show && preview?.path === path && preview.version === version ? preview.url : '' }
}

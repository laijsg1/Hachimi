import { t } from '../i18n/index.ts'

export const attachmentAccept = '.png,.jpg,.jpeg,.gif,.webp,.txt,.pdf,.csv,.ts,.tsx,.js,.jsx,.py,.rs,.go,.md,.json,.yaml,.yml,.toml,.sql,.sh,.log,.heic'

export class AttachmentError extends Error {
  readonly code: 'file_too_large' | 'image_compress_failed'

  constructor(code: 'file_too_large' | 'image_compress_failed', message: string) {
    super(message)
    this.code = code
  }
}

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic'])
const compressible = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic'])
const compressThresholdBytes = 300 * 1024
const maxImageEdge = 1600
const targetImageBytes = Math.round(1.2 * 1024 * 1024)
const maxImageBytes = 3 * 1024 * 1024
const jpegQuality = 0.8

export function normalizeMediaType(type: string) {
  return type.split(';')[0]?.trim().toLowerCase() ?? ''
}

export function isImageType(type: string) { return imageTypes.has(normalizeMediaType(type)) }

export function isSvgType(type: string) { return normalizeMediaType(type) === 'image/svg+xml' }

export function isPreviewableImageType(type: string) {
  const normalized = normalizeMediaType(type)
  return imageTypes.has(normalized) || normalized === 'image/svg+xml'
}

export function uploadType(file: File) {
  const ext = file.name.toLowerCase().split('.').at(-1)
  if (ext === 'heic') return 'image/heic'
  if (ext === 'pdf') return 'application/pdf'
  if (ext === 'json') return 'application/json'
  if (ext === 'md') return 'text/markdown'
  if (ext && attachmentAccept.split(',').includes('.' + ext) && !/^(?:png|jpe?g|gif|webp|heic)$/u.test(ext)) return 'text/plain'
  const normalized = normalizeMediaType(file.type)
  if (isImageType(normalized)) return normalized
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext && compressible.has('image/' + ext)) return 'image/' + ext
  return normalized || file.type
}

export async function canPreviewImage(blob: Blob, signal?: AbortSignal): Promise<boolean> {
  const type = normalizeMediaType(blob.type)
  if (!isPreviewableImageType(type)) return false
  if (type !== 'image/heic') return true
  if (typeof Image === 'undefined' || typeof URL.createObjectURL !== 'function') return false
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    return !signal?.aborted
  } catch {
    return false
  } finally {
    URL.revokeObjectURL(url)
  }
}

function jpeg(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => {
    if (blob) resolve(blob)
    else reject(new AttachmentError('image_compress_failed', t('errors.imageCompressFailed')))
  }, 'image/jpeg', jpegQuality))
}

async function compress(file: File, signal: AbortSignal) {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    signal.throwIfAborted()
    const longestEdge = Math.max(image.naturalWidth, image.naturalHeight)
    if (file.size <= compressThresholdBytes && longestEdge <= maxImageEdge) return file
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new AttachmentError('image_compress_failed', t('errors.imageCompressFailed'))
    let ratio = Math.min(1, maxImageEdge / Math.max(1, longestEdge))
    for (;;) {
      canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio))
      canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio))
      context.fillStyle = '#fff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      const blob = await jpeg(canvas)
      signal.throwIfAborted()
      const currentEdge = Math.max(canvas.width, canvas.height)
      if (blob.size <= targetImageBytes || (blob.size <= maxImageBytes && (ratio <= 0.25 || currentEdge <= 800))) {
        return new File([blob], file.name.replace(/\.[^.]+$/u, '') + '.jpg', { type: blob.type || 'image/jpeg' })
      }
      if (canvas.width <= 1 && canvas.height <= 1) throw new AttachmentError('file_too_large', t('errors.fileTooLarge'))
      ratio *= 0.75
    }
  } finally { URL.revokeObjectURL(url) }
}

export async function prepareAttachment(file: File, signal: AbortSignal) {
  const type = uploadType(file)
  const input = type === file.type ? file : new File([file], file.name, { type, lastModified: file.lastModified })
  if (compressible.has(type)) {
    const canEncodeInDom = typeof Image !== 'undefined' && typeof document !== 'undefined' && typeof URL.createObjectURL === 'function'
    if (file.size > compressThresholdBytes || canEncodeInDom) {
      try { return await compress(input, signal) }
      catch (error) {
        if (signal.aborted) throw error
        if (file.size > maxImageBytes) {
          if (type === 'image/heic') throw new AttachmentError('file_too_large', t('errors.fileTooLarge'))
          throw error
        }
        if (file.size <= compressThresholdBytes || type === 'image/heic') return input
        throw error
      }
    }
  }
  const limit = isImageType(type) || type === 'application/pdf' ? maxImageBytes : 256 * 1024
  if (file.size > limit) throw new AttachmentError('file_too_large', t('errors.fileTooLarge'))
  return input
}

export const attachmentAccept = '.png,.jpg,.jpeg,.gif,.webp,.txt,.pdf,.csv,.ts,.tsx,.js,.jsx,.py,.rs,.go,.md,.json,.yaml,.yml,.toml,.sql,.sh,.log,.heic'

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic'])
const compressible = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic'])
const maxImageBytes = 3 * 1024 * 1024

export function isImageType(type: string) { return imageTypes.has(type) }

export function uploadType(file: File) {
  const ext = file.name.toLowerCase().split('.').at(-1)
  if (ext === 'heic') return 'image/heic'
  if (ext === 'pdf') return 'application/pdf'
  if (ext === 'json') return 'application/json'
  if (ext === 'md') return 'text/markdown'
  if (ext && attachmentAccept.split(',').includes('.' + ext) && !/^(?:png|jpe?g|gif|webp|heic)$/u.test(ext)) return 'text/plain'
  if (isImageType(file.type)) return file.type
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext && compressible.has('image/' + ext)) return 'image/' + ext
  return file.type
}

export async function canPreviewImage(blob: Blob, signal?: AbortSignal): Promise<boolean> {
  if (!isImageType(blob.type)) return false
  if (blob.type !== 'image/heic') return true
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
    else reject(new Error('无法压缩图片'))
  }, 'image/jpeg', 0.85))
}

async function compress(file: File, signal: AbortSignal) {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    signal.throwIfAborted()
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error('无法压缩图片')
    let ratio = Math.min(1, 2560 / Math.max(image.naturalWidth, image.naturalHeight))
    for (;;) {
      canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio))
      canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio))
      context.fillStyle = '#fff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
      const blob = await jpeg(canvas)
      signal.throwIfAborted()
      if (blob.size <= maxImageBytes) return new File([blob], file.name.replace(/\.[^.]+$/u, '') + '.jpg', { type: blob.type })
      ratio *= 0.75
    }
  } finally { URL.revokeObjectURL(url) }
}

export async function prepareAttachment(file: File, signal: AbortSignal) {
  const type = uploadType(file)
  const input = type === file.type ? file : new File([file], file.name, { type, lastModified: file.lastModified })
  if (compressible.has(type) && file.size > maxImageBytes) {
    try { return await compress(input, signal) }
    catch (error) {
      if (signal.aborted) throw error
      if (type === 'image/heic') throw new Error('文件大小超限')
      throw error
    }
  }
  const limit = isImageType(type) || type === 'application/pdf' ? maxImageBytes : 256 * 1024
  if (file.size > limit) throw new Error('文件大小超限')
  return input
}

import { WorkbenchError } from './workbench-error.ts'

const MiB = 1024 * 1024
const unsupported = () => new WorkbenchError(415, '不支持的附件格式')
const ascii = (bytes: Buffer, start: number, end: number) => bytes.toString('latin1', start, end)
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

function jpegSize(bytes: Buffer) {
  let offset = 2
  while (offset + 4 <= bytes.length && bytes[offset] === 255) {
    while (bytes[offset] === 255) offset += 1
    const marker = bytes[offset++]
    if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 8) {
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)] as const
    }
    offset += length
  }
  throw unsupported()
}

function webpSize(bytes: Buffer) {
  if (bytes.length < 30 || bytes.readUInt32LE(4) + 8 !== bytes.length) throw unsupported()
  const chunk = ascii(bytes, 12, 16)
  if (chunk === 'VP8X' && bytes.readUInt32LE(16) === 10) {
    return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)] as const
  }
  if (chunk === 'VP8L' && bytes[20] === 0x2f && bytes.readUInt32LE(16) >= 5) {
    const bits = bytes.readUInt32LE(21)
    return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)] as const
  }
  if (chunk === 'VP8 ' && bytes.readUIntLE(23, 3) === 0x2a019d && bytes.readUInt32LE(16) >= 10) {
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff] as const
  }
  throw unsupported()
}

function imageFormat(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(pngSignature)) {
    if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || ascii(bytes, 12, 16) !== 'IHDR') throw unsupported()
    return { mediaType: 'image/png', size: [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] as const }
  }
  if (bytes[0] === 255 && bytes[1] === 216) return { mediaType: 'image/jpeg', size: jpegSize(bytes) }
  if (/^GIF8[79]a$/u.test(ascii(bytes, 0, 6))) {
    if (bytes.length < 13) throw unsupported()
    return { mediaType: 'image/gif', size: [bytes.readUInt16LE(6), bytes.readUInt16LE(8)] as const }
  }
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return { mediaType: 'image/webp', size: webpSize(bytes) }
}

const measurableImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function detectImageDimensions(bytes: Buffer, mediaType: string): { width: number | null; height: number | null } {
  const baseType = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!measurableImageTypes.has(baseType)) return { width: null, height: null }
  try {
    const detected = imageFormat(bytes)
    if (!detected) return { width: null, height: null }
    const [width, height] = detected.size
    if (Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) {
      return { width, height }
    }
  } catch {
    // Malformed image header: fall back to null dimensions rather than failing report sealing.
  }
  return { width: null, height: null }
}

export function attachmentFormat(bytes: Buffer, declared: string) {
  const type = declared.split(';', 1)[0]?.trim().toLowerCase()
  const pdf = /^%PDF-[12]\.\d[\r\n]/u.test(ascii(bytes, 0, 16)) && /%%EOF\s*$/u.test(ascii(bytes, Math.max(0, bytes.length - 1024), bytes.length))
  const boxSize = bytes.length >= 16 ? bytes.readUInt32BE(0) : 0
  const heic = boxSize >= 16 && boxSize <= bytes.length && ascii(bytes, 4, 8) === 'ftyp'
    && [ascii(bytes, 8, 12), ...ascii(bytes, 16, boxSize).match(/.{4}/gu) ?? []].some((brand) => ['heic', 'heix', 'hevc', 'hevx'].includes(brand))
  if (pdf || heic) {
    if (bytes.length > 3 * MiB) throw new WorkbenchError(413, '附件过大')
    return { mediaType: pdf ? 'application/pdf' : 'image/heic', width: null, height: null }
  }
  if (ascii(bytes, 0, 1024).includes('%PDF-')) throw unsupported()
  const image = imageFormat(bytes)
  if (image) {
    const [width, height] = image.size
    if (bytes.length > 3 * MiB || !width || !height || width > 8192 || height > 8192 || width * height > 24_000_000) {
      throw new WorkbenchError(413, '图片大小或像素数超限')
    }
    return { mediaType: image.mediaType, width, height }
  }
  if (!type || !['text/plain', 'text/markdown', 'application/json', 'application/octet-stream'].includes(type)) throw unsupported()
  if (bytes.length > 256 * 1024) throw new WorkbenchError(413, '文本附件过大')
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if ([...text].some((char) => {
      const code = char.charCodeAt(0)
      return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127
    })) throw unsupported()
    if (type === 'application/json') JSON.parse(text)
  } catch {
    throw unsupported()
  }
  return { mediaType: type === 'application/octet-stream' ? 'text/plain' : type, width: null, height: null }
}

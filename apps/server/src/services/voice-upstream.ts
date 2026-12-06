import type { VoiceStreamErrorCode } from '@hachimi/protocol'
import type { RawData } from 'ws'
import { OutboundError } from '../security/outbound-response.ts'
import { OutboundWsStatusError } from '../security/outbound-ws.ts'

export type VoiceAdapterEvent =
  | { type: 'interim'; segmentId: string; text: string }
  | { type: 'final'; segmentId: string; text: string }
  | { type: 'done' }
  | { type: 'error'; code: VoiceStreamErrorCode }

export type VoiceUpstreamAdapter = {
  sendAudio: (chunk: Buffer) => void
  stop: () => void
  close: () => void
}

export function mapOutboundWsError(error: unknown): VoiceStreamErrorCode {
  if (error instanceof OutboundWsStatusError) {
    if (error.statusCode === 401 || error.statusCode === 403) return 'auth-failed'
    if (error.statusCode === 429) return 'rate-limited'
    if (error.statusCode >= 500) return 'unavailable'
    return 'network'
  }
  if (error instanceof OutboundError) {
    if (error.code === 'outbound_busy') return 'rate-limited'
    if (error.code === 'outbound_url' || error.code === 'outbound_destination') return 'unavailable'
    return 'network'
  }
  return 'network'
}

export function decodeWsText(data: RawData): string | null {
  try {
    const bytes = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data)
    return bytes.toString('utf8')
  } catch {
    return null
  }
}

export function createPreReadyBuffer(maxBytes: number) {
  const chunks: Buffer[] = []
  let totalBytes = 0

  return {
    push(chunk: Buffer) {
      if (chunk.byteLength === 0) return
      let next = chunk
      if (next.byteLength > maxBytes) {
        const drop = next.byteLength - maxBytes
        const aligned = drop + (drop % 2)
        next = next.subarray(Math.min(aligned, next.byteLength))
        chunks.length = 0
        totalBytes = 0
      }
      if (next.byteLength === 0) return
      chunks.push(next)
      totalBytes += next.byteLength
      while (totalBytes > maxBytes && chunks.length > 0) {
        const dropped = chunks.shift()!
        totalBytes -= dropped.byteLength
      }
    },
    flush(send: (chunk: Buffer) => void) {
      if (!chunks.length) return
      for (const chunk of chunks.splice(0)) {
        totalBytes -= chunk.byteLength
        send(chunk)
      }
      totalBytes = 0
    },
    clear() {
      chunks.length = 0
      totalBytes = 0
    },
  }
}

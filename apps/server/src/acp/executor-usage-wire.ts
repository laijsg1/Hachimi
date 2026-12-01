import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { Transform } from 'node:stream'
import { z } from 'zod'
import { usageIdentifier, usageRowLimit } from '../model-usage-values.ts'

const chunkBytes = 64 * 1024
const frameBytes = 2 * 1024 * 1024
const identifier = z.string().refine((value) => usageIdentifier(value) !== null)
const counts = z.int().nonnegative().nullable()
const acpFrame = z.strictObject({ type: z.literal('acp'), data: z.base64().max(chunkBytes * 4 / 3 + 4) })
const snapshotFrame = z.strictObject({
  type: z.literal('snapshot'),
  attemptId: z.uuid(),
  window: z.strictObject({
    capture: z.enum(['read', 'partial', 'missing', 'unavailable', 'ambiguous']),
    rows: z.array(z.strictObject({
      rowid: z.int(), model: identifier.nullable(), inputMiss: counts, cacheRead: counts, output: counts, bad: z.boolean(),
    })).max(usageRowLimit),
  }),
})
export const supervisorFrame = z.discriminatedUnion('type', [
  acpFrame, snapshotFrame, z.strictObject({ type: z.literal('ended') }),
  z.strictObject({ type: z.literal('storage'), stored: z.boolean() }),
])
export const gatewayFrame = z.discriminatedUnion('type', [
  acpFrame,
  z.strictObject({ type: z.literal('watch'), attemptId: z.uuid(), sessionId: identifier }),
  z.strictObject({ type: z.literal('ack'), attemptId: z.uuid() }),
  z.strictObject({ type: z.literal('collect'), attemptId: z.uuid() }),
  z.strictObject({ type: z.literal('stop'), retain: z.literal(true).optional() }),
])

export async function readExecutorBytes(socket: Socket, size: number, signal: AbortSignal) {
  const ended = new AbortController()
  const abort = () => ended.abort()
  socket.once('end', abort).once('close', abort)
  const deadline = AbortSignal.any([signal, ended.signal])
  try {
    for (;;) {
      deadline.throwIfAborted()
      if (socket.destroyed || socket.readableEnded) throw new Error('executor_disconnected')
      const part: unknown = socket.read(size)
      if (Buffer.isBuffer(part)) return part
      await once(socket, 'readable', { signal: deadline })
    }
  } finally {
    socket.off('end', abort).off('close', abort)
  }
}

export async function acceptUsageProtocol(socket: Socket) {
  const first = await readExecutorBytes(socket, 1, AbortSignal.timeout(10_000))
  if (first[0] !== 0) {
    socket.unshift(first)
    return undefined
  }
  const nonce = (await readExecutorBytes(socket, 32, AbortSignal.timeout(750))).toString('ascii')
  if (!/^[a-f0-9]{32}$/u.test(nonce)) throw new Error('executor_usage_version')
  const id = randomUUID()
  socket.write('usage/1 ' + nonce + ' ' + id + '\n')
  return id
}

export async function negotiateUsageProtocol(socket: Socket, signal: AbortSignal) {
  const nonce = randomBytes(16).toString('hex')
  socket.write('\0' + nonce)
  const prefix = 'usage/1 ' + nonce + ' '
  const bytes = await readExecutorBytes(socket, prefix.length + 37, AbortSignal.any([signal, AbortSignal.timeout(750)]))
  const line = bytes.toString('ascii')
  if (!line.startsWith(prefix) || !line.endsWith('\n')) throw new Error('executor_usage_version')
  return z.uuid().parse(line.slice(prefix.length, -1))
}

export function sendExecutorFrame(socket: Socket, frame: z.infer<typeof gatewayFrame> | z.infer<typeof supervisorFrame>) {
  if (!socket.destroyed && !socket.writableEnded) socket.write(JSON.stringify(frame) + '\n')
}

export function encodeExecutorAcp() {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      for (let start = 0; start < chunk.length; start += chunkBytes) {
        this.push(JSON.stringify({ type: 'acp', data: chunk.subarray(start, start + chunkBytes).toString('base64') }) + '\n')
      }
      callback()
    },
  })
}

export function decodeExecutorAcp<T extends { type: string }>(schema: { parse(value: unknown): T },
  control: (frame: Exclude<T, { type: 'acp' }>) => void) {
  let parts: Buffer[] = []
  let size = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        let start = 0
        while (start < chunk.length) {
          const newline = chunk.indexOf(10, start)
          const part = chunk.subarray(start, newline === -1 ? chunk.length : newline)
          size += part.length
          if (size > frameBytes) throw new Error('executor_usage_frame_limit')
          parts.push(part)
          if (newline === -1) break
          const frame = schema.parse(JSON.parse(Buffer.concat(parts, size).toString('utf8')))
          parts = []
          size = 0
          if (frame.type === 'acp' && 'data' in frame && typeof frame.data === 'string') {
            this.push(Buffer.from(frame.data, 'base64'))
          } else control(frame as Exclude<T, { type: 'acp' }>)
          start = newline + 1
        }
        callback()
      } catch {
        callback(new Error('executor_usage_frame_invalid'))
      }
    },
  })
}

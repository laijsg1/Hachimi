import { createConnection } from 'node:net'
import { z } from 'zod'
import type { RouterModel } from './router-channel.ts'

const modelFrame = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string().max(65536) }),
  z.strictObject({ type: z.literal('tool'), name: z.string().max(64), callId: z.string().max(160), input: z.unknown() }),
  z.strictObject({ type: z.literal('done') }),
])
const maxFrameBytes = 128 * 1024
const routerDeadlineMs = 30_000

export function socketRouterModel(path: string): RouterModel {
  return async ({ userText, attachmentIds, signal, text, tool }) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(routerDeadlineMs)])
    const socket = createConnection({ path, signal: deadline })
    socket.on('error', () => socket.destroy())
    socket.write(JSON.stringify({ version: 1, type: 'prompt', userText, attachmentIds,
      tools: ['dispatch_worker', 'list_workers', 'stop_worker', 'steer_worker'] }) + '\n')
    let buffer = Buffer.alloc(0)
    try {
      for await (const part of socket) {
        if (!Buffer.isBuffer(part) || buffer.length + part.length > maxFrameBytes) return 'failed'
        buffer = Buffer.concat([buffer, part])
        for (let end = buffer.indexOf(10); end !== -1; end = buffer.indexOf(10)) {
          deadline.throwIfAborted()
          const { data, success } = modelFrame.safeParse(JSON.parse(buffer.subarray(0, end).toString('utf8')))
          buffer = buffer.subarray(end + 1)
          if (!success) return 'failed'
          if (data.type === 'done') return 'completed'
          if (data.type === 'text') text(data.text)
          else {
            const { callId, name, input } = data
            const result = tool({ name, callId, input })
            if (!socket.write(JSON.stringify({ type: 'tool_result', callId, result }) + '\n')) return 'failed'
          }
        }
      }
      return signal.aborted ? 'cancelled' : 'failed'
    } catch {
      return signal.aborted ? 'cancelled' : 'failed'
    } finally {
      socket.destroy()
    }
  }
}

import { once } from 'node:events'
import { realpathSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import type { Socket } from 'node:net'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import type { RouterModel } from './router-channel.ts'
import { untilRouterAbort } from './router-lifetime.ts'
import { routerToolNames } from './router-tools.ts'

const version = z.union([z.literal(1), z.literal(2)]).optional()
const modelFrame = z.discriminatedUnion('type', [
  z.strictObject({ version, type: z.literal('text'), text: z.string().max(65536) }),
  z.strictObject({ version, type: z.literal('tool'), name: z.string().max(64), callId: z.string().max(160), input: z.unknown() }),
  z.strictObject({ version, type: z.literal('done') }),
])
const maxFrameBytes = 128 * 1024
const maxStreamBytes = 512 * 1024

function trustedSocket(path: string, executors: readonly string[]) {
  const target = realpathSync(path)
  const socket = statSync(target)
  const safeDirectory = (directory: string) => {
    const entry = statSync(directory)
    return entry.isDirectory() && (entry.mode & 0o022) === 0
  }
  if (!socket.isSocket() || (socket.mode & 0o022) !== 0 || !safeDirectory(dirname(target))
    || !safeDirectory(dirname(resolve(path)))) throw new Error('router_socket_permissions')
  for (const executor of executors) {
    if (resolve(path) === resolve(executor)) throw new Error('router_socket_conflict')
    let resolved: string
    try { resolved = realpathSync(executor) }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    const info = statSync(resolved)
    if (target === resolved || (socket.dev === info.dev && socket.ino === info.ino)) throw new Error('router_socket_conflict')
  }
  return target
}

async function writeFrame(socket: Socket, frame: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!socket.write(JSON.stringify(frame) + '\n')) await once(socket, 'drain', { signal })
}

export const defaultRouterSocketTimeoutMs = 105_000

export function socketRouterModel(path: string, executors: readonly string[] = []): RouterModel {
  return async ({ userText, attachmentIds, signal, text, tool, context, coordination, onDisconnected }) => {
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(defaultRouterSocketTimeoutMs)])
    const disconnected = new AbortController()
    const deadline = AbortSignal.any([lifetime, disconnected.signal])
    let socket: Socket | undefined
    let submitted = false
    const interrupted = () => submitted ? 'interrupted_unknown' as const : signal.aborted ? 'cancelled' as const : 'failed' as const
    try {
      socket = createConnection({ path: trustedSocket(path, executors), signal: lifetime })
      const revoke = () => { disconnected.abort(); onDisconnected?.() }
      socket.on('error', revoke)
      socket.once('close', revoke)
      await once(socket, 'connect', { signal: deadline })
      submitted = true
      await writeFrame(socket, { version: 2, type: 'prompt', userText, attachmentIds, context, coordination, tools: routerToolNames }, deadline)
      let overflow: Buffer = Buffer.alloc(0)
      let bytes = 0
      for await (const part of socket) {
        if (!Buffer.isBuffer(part) || (bytes += part.length) > maxStreamBytes) return interrupted()
        let start = 0
        for (let end = part.indexOf(10); end !== -1; end = part.indexOf(10, start)) {
          deadline.throwIfAborted()
          const line = part.subarray(start, end)
          if (overflow.length + line.length > maxFrameBytes) return interrupted()
          const frame = JSON.parse((overflow.length ? Buffer.concat([overflow, line]) : line).toString('utf8')) as unknown
          overflow = Buffer.alloc(0)
          start = end + 1
          const parsed = modelFrame.safeParse(frame)
          if (!parsed.success) return interrupted()
          const { data } = parsed
          if (data.type === 'done') return 'completed'
          if (data.type === 'text') text(data.text)
          else {
            const { callId, name, input } = data
            const result = await untilRouterAbort(Promise.resolve(tool({ name, callId, input })), deadline)
            submitted = true
      await writeFrame(socket, { version: 2, type: 'tool_result', callId, result }, deadline)
          }
        }
        const tail = part.subarray(start)
        if (overflow.length + tail.length > maxFrameBytes) return interrupted()
        overflow = overflow.length ? Buffer.concat([overflow, tail]) : tail
      }
      return interrupted()
    } catch {
      return interrupted()
    } finally {
      if (socket && !socket.closed) {
        const closed = new Promise<void>((resolveClose) => socket?.once('close', resolveClose))
        socket.destroy()
        await closed
      }
    }
  }
}

import type { Socket } from 'node:net'
import { z } from 'zod'
import { readExecutorBytes } from './executor-usage-wire.ts'
import { routerActivationSchema } from './router-cache-scope.ts'

const mount = routerActivationSchema.shape.mount
const request = z.discriminatedUnion('mode', [
  z.strictObject({ version: z.literal(1), mode: z.literal('coord'), mount, activation: routerActivationSchema.optional() }),
  z.strictObject({ version: z.literal(1), mode: z.literal('zero_tool') }),
  z.strictObject({ version: z.literal(1), mode: z.literal('purge'), homeScope: z.uuid().optional() }),
])
type Request = z.infer<typeof request>
const marker = 4
const limit = 4096

export async function readRouterPreface(socket: Socket, signal: AbortSignal) {
  const header = await readExecutorBytes(socket, 3, signal)
  const size = header.readUInt16BE(1)
  if (header[0] !== marker || size < 1 || size > limit) throw new Error('router_preface_invalid')
  const value = await readExecutorBytes(socket, size, signal)
  return request.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value)))
}

export async function sendRouterPreface(socket: Socket, input: unknown, signal: AbortSignal) {
  const value = Buffer.from(JSON.stringify(request.parse(input) satisfies Request))
  if (value.length > limit) throw new Error('router_preface_invalid')
  const header = Buffer.alloc(3)
  header[0] = marker
  header.writeUInt16BE(value.length, 1)
  socket.write(Buffer.concat([header, value]))
  const accepted = await readExecutorBytes(socket, 1, signal)
  if (accepted[0] === 5) throw new Error('router_vps_busy')
  if (accepted[0] === 6) throw new Error('router_vps_purging')
  if (accepted[0] !== marker) throw new Error('router_preface_rejected')
}

export function acceptRouterPreface(socket: Socket, status: 'accepted' | 'busy' | 'purging' = 'accepted') {
  return new Promise<void>((resolve, reject) => socket.write(Buffer.from([{ accepted: marker, busy: 5, purging: 6 }[status]]),
    (error) => error ? reject(error) : resolve()))
}

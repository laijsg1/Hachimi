import { once } from 'node:events'
import type { Socket } from 'node:net'
import { projectDirectorySchema } from '@hachimi/protocol'
import { z } from 'zod'
import { workerActivationSchema } from './worker-cache-scope.ts'

export const workerCacheMarker = 3
export type WorkerSocketScope = {
  cwd: string; reportScope: string; activation?: z.infer<typeof workerActivationSchema>; scoped?: true
}
const maxPreface = 256 * 1024
const launch = z.strictObject({
  cwd: projectDirectorySchema, reportScope: z.uuid(), activation: workerActivationSchema.optional(),
})
const waitRequest = z.strictObject({
  environment: z.enum(['tools', 'clean']).optional(),
  type: z.literal('wait'), cwd: projectDirectorySchema, reportScope: z.uuid(), command: z.string().min(1).max(32768),
})
const control = z.strictObject({ type: z.enum(['purge', 'probe']), homeScope: z.uuid().optional() })

export async function readWorkerScope(socket: Socket, allowControl = false) {
  const signal = AbortSignal.timeout(3000)
  const parts: Buffer[] = []
  let size = 0
  for (;;) {
    const part: unknown = socket.read()
    if (Buffer.isBuffer(part)) {
      if ((size += part.length) > maxPreface) throw new Error('invalid_worker_scope')
      parts.push(part)
      const newline = part.indexOf(10)
      if (newline !== -1) {
        if (newline !== part.length - 1) throw new Error('invalid_worker_scope')
        const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size)))
        const request = allowControl && z.union([control, waitRequest]).safeParse(data)
        if (request && request.success) return request.data
        return launch.parse(data)
      }
    }
    if (socket.destroyed || socket.readableEnded) throw new Error('worker_scope_disconnected')
    await once(socket, 'readable', { signal })
  }
}

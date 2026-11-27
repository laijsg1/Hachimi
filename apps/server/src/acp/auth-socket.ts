import { randomUUID } from 'node:crypto'
import { createConnection, createServer } from 'node:net'
import type { Socket } from 'node:net'
import { agyAuthAccountStateSchema, agyAuthAttemptSchema, agyAuthCompleteRequestSchema, agyAuthModeSchema, agyUsageResponseSchema, agyUsageTierSchema, sessionConfigSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { AuthExecutorError } from './auth-executor.ts'
import type { AuthExecutor } from './auth-executor.ts'

const maxFrame = 64 * 1024
const frameMs = 2000
const rpcMs = 18_000
const maxConnections = 8
const id = z.string().min(1).max(128)
const principal = { principalId: id }
const envelope = { v: z.literal(1), id }
const requestSchema = z.discriminatedUnion('method', [
  z.strictObject({ ...envelope, method: z.literal('status'), params: z.strictObject({ principalId: id.optional(), probeAccount: z.boolean().optional() }) }),
  z.strictObject({ ...envelope, method: z.literal('usage'), params: z.strictObject({ forceRefresh: z.boolean().optional() }) }),
  z.strictObject({ ...envelope, method: z.literal('start_login'), params: z.strictObject({ ...principal, mode: agyAuthModeSchema }) }),
  z.strictObject({ ...envelope, method: z.literal('complete_login'), params: agyAuthCompleteRequestSchema.extend(principal) }),
  z.strictObject({ ...envelope, method: z.literal('cancel_login'), params: z.strictObject({ ...principal, attemptId: id }) }),
  z.strictObject({ ...envelope, method: z.literal('logout'), params: z.strictObject({}) }),
])
const responseSchema = z.union([
  z.strictObject({ ...envelope, result: z.unknown().refine((value) => value !== undefined) }),
  z.strictObject({ ...envelope, error: z.strictObject({ code: z.int(), message: z.string().max(128) }) }),
])
const statusSchema = z.strictObject({
  state: agyAuthAccountStateSchema, canLogout: z.boolean(), version: z.string().max(512).optional(),
  tier: agyUsageTierSchema.optional(), config: sessionConfigSchema.optional(), revision: id.optional(), busy: z.boolean().optional(), attempt: agyAuthAttemptSchema.optional(),
})
type Request = z.infer<typeof requestSchema>
type Call = Request extends infer Entry ? Entry extends Request ? Omit<Entry, 'v' | 'id'> : never : never

function readFrame(socket: Socket, timeoutMs: number, deadlineMs = timeoutMs) {
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let frameTimer: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(fail, deadlineMs).unref()
    function cleanup() {
      clearTimeout(timer)
      clearTimeout(frameTimer)
      socket.off('data', read)
      socket.off('close', fail)
      socket.off('end', fail)
    }
    function fail() {
      cleanup()
      reject(new AuthExecutorError(502, 'invalid_auth_frame'))
    }
    function read(chunk: Buffer) {
      frameTimer ??= setTimeout(fail, timeoutMs).unref()
      size += chunk.length
      if (size > maxFrame) return fail()
      chunks.push(chunk)
      const newline = chunk.indexOf(10)
      if (newline === -1) return
      if (newline !== chunk.length - 1) return fail()
      try {
        const frame: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
        cleanup()
        resolve(frame)
      } catch {
        fail()
      }
    }
    socket.on('data', read)
    socket.once('close', fail)
    socket.once('end', fail)
  })
}

function encode(value: unknown) {
  const frame = JSON.stringify(value) + '\n'
  if (Buffer.byteLength(frame) > maxFrame) throw new AuthExecutorError(502, 'invalid_auth_frame')
  return frame
}

async function dispatch(executor: AuthExecutor, request: Request) {
  switch (request.method) {
    case 'status': return executor.status(request.params.principalId, request.params.probeAccount)
    case 'usage': return executor.usage(request.params.forceRefresh)
    case 'start_login': return executor.start(request.params.mode, request.params.principalId)
    case 'complete_login': return executor.complete(request.params.attemptId, request.params.code, request.params.principalId)
    case 'cancel_login': await executor.cancel(request.params.attemptId, request.params.principalId); return null
    case 'logout': await executor.logout(); return null
  }
}

export function createAuthSocket(executor: AuthExecutor) {
  const sockets = new Set<Socket>()
  async function serve(socket: Socket) {
    const request = requestSchema.parse(await readFrame(socket, frameMs))
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => timeout.reject(new AuthExecutorError(504, 'auth_timeout')), rpcMs).unref()
    try {
      const result = await Promise.race([dispatch(executor, request), timeout.promise])
      socket.end(encode({ v: 1, id: request.id, result }))
    } catch (error) {
      const problem = error instanceof AuthExecutorError ? { code: error.code, message: error.message } : { code: 502, message: 'auth_executor_failed' }
      socket.end(encode({ v: 1, id: request.id, error: problem }))
    } finally {
      clearTimeout(timer)
    }
  }
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy())
    if (sockets.size >= maxConnections) return socket.destroy()
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    const lifetime = setTimeout(() => socket.destroy(), frameMs + rpcMs).unref()
    socket.once('close', () => clearTimeout(lifetime))
    void serve(socket).catch(() => socket.destroy())
  })
  return {
    server,
    close() {
      server.close()
      for (const socket of sockets) socket.destroy()
      return executor.close()
    },
  }
}

export function connectAuthSocket(path: string): AuthExecutor {
  const sockets = new Set<Socket>()
  let closed = false
  async function rpc(call: Call) {
    if (closed) throw new AuthExecutorError(503, 'executor_unavailable')
    const id = randomUUID()
    const frame = encode({ v: 1, id, ...call })
    const socket = createConnection({ path })
    sockets.add(socket)
    let unavailable = false
    socket.on('error', (error: NodeJS.ErrnoException) => {
      unavailable = ['ENOENT', 'ECONNREFUSED', 'EACCES'].includes(error.code ?? '')
      socket.destroy()
    })
    try {
      const pending = readFrame(socket, frameMs, rpcMs)
      socket.end(frame)
      const reply = responseSchema.parse(await pending)
      if (reply.id !== id) throw new AuthExecutorError(502, 'invalid_auth_frame')
      if ('error' in reply) throw new AuthExecutorError(reply.error.code, reply.error.message)
      return reply.result
    } catch (error) {
      if (unavailable) throw new AuthExecutorError(503, 'executor_unavailable')
      throw error
    } finally {
      sockets.delete(socket)
      socket.destroy()
    }
  }

  return {
    async status(principalId, probeAccount) { return statusSchema.parse(await rpc({ method: 'status', params: { principalId, probeAccount } })) },
    async usage(forceRefresh) { return agyUsageResponseSchema.parse(await rpc({ method: 'usage', params: { forceRefresh } })) },
    async start(mode, principalId) { return agyAuthAttemptSchema.parse(await rpc({ method: 'start_login', params: { mode, principalId } })) },
    async complete(attemptId, code, principalId) {
      return agyAuthAttemptSchema.parse(await rpc({ method: 'complete_login', params: { attemptId, code, principalId } }))
    },
    async cancel(attemptId, principalId) { await rpc({ method: 'cancel_login', params: { attemptId, principalId } }) },
    async logout() { await rpc({ method: 'logout', params: {} }) },
    async close() {
      closed = true
      for (const socket of sockets) socket.destroy()
    },
  }
}

import { workerCacheMarker } from './worker-cache-preface.ts'
import type { WorkerSocketScope } from './worker-cache-preface.ts'
import { negotiateUsageProtocol } from './executor-usage-wire.ts'
import { executorUsageClient } from './executor-usage-client.ts'
import { once } from 'node:events'
import { createConnection } from 'node:net'

export async function connectExecutor(path: string, signal = AbortSignal.timeout(10000)) {
  const socket = createConnection(path)
  socket.on('error', () => socket.destroy())
  try {
    await once(socket, 'readable', { signal })
    const version: unknown = socket.read(1)
    if (!Buffer.isBuffer(version) || version[0] !== 1) throw new Error('执行器未就绪')
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

export async function waitForExecutor(path: string) {
  const signal = AbortSignal.timeout(10000)
  const socket = await connectExecutor(path, signal)
  try {
    const closed = once(socket, 'close', { signal })
    socket.end()
    socket.resume()
    await closed
  } finally {
    socket.destroy()
  }
}

async function connectWorker(path: string, scope: WorkerSocketScope | undefined, signal: AbortSignal) {
  const socket = await connectExecutor(path, signal)
  if (scope) {
    try {
      const ready = once(socket, 'readable', { signal })
      const { scoped, ...preface } = scope
      if (scope.activation || scoped) socket.write(Buffer.from([workerCacheMarker]))
      socket.write(JSON.stringify(preface) + '\n')
      await ready
      const accepted: unknown = socket.read(1)
      if (!Buffer.isBuffer(accepted) || accepted[0] !== 2) throw new Error('project_execution_unavailable')
    } catch (error) {
      socket.destroy()
      throw error
    }
  }
  return socket
}

export async function launchSocketExecutor(path: string, scope?: WorkerSocketScope) {
  const signal = AbortSignal.timeout(10_000)
  let socket = await connectWorker(path, scope, signal)
  try {
    const processId = await negotiateUsageProtocol(socket, signal)
    return executorUsageClient(socket, processId, Boolean(scope?.activation))
  } catch {
    // An older service has no usage handshake. Reconnect before sending any ACP request.
    await closeSocket(socket)
    if (scope?.activation || scope?.scoped) throw new Error('worker_cache_transport_unavailable')
    socket = await connectWorker(path, scope, signal)
  }
  const closed = new Promise<{ code: null; signal: null }>((resolve) => {
    socket.once('close', () => resolve({ code: null, signal: null }))
  })
  return {
    stdin: socket,
    stdout: socket,
    closed,
    disconnected: closed.then(() => undefined),
    drained: undefined,
    stored: () => Promise.resolve(false),
    async stop(_retain?: boolean) {
      socket.end()
      socket.resume()
      await closed
    },
  }
}

export async function closeSocket(socket: ReturnType<typeof createConnection>) {
  if (socket.closed) return
  const closed = new Promise<void>((resolve) => socket.once('close', resolve))
  socket.end()
  socket.resume()
  const timeout = setTimeout(() => socket.destroy(), 2000).unref()
  try { await closed }
  finally { clearTimeout(timeout) }
}

export async function workerCacheSocket(path: string, type: 'probe' | 'purge', homeScope?: string) {
  const signal = AbortSignal.timeout(5000)
  const socket = await connectExecutor(path, signal)
  try {
    const response = once(socket, 'readable', { signal })
    socket.write(Buffer.from([workerCacheMarker]))
    socket.write(JSON.stringify({ type, homeScope }) + '\n')
    await response
    const accepted: unknown = socket.read(1)
    return Buffer.isBuffer(accepted) && accepted[0] === 2
  } finally {
    await closeSocket(socket)
  }
}

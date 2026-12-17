import { generationStorage } from '../db/agy-usage-counts.ts'
import { acceptUsageProtocol } from './executor-usage-wire.ts'
import { serveExecutorUsage } from './executor-usage-supervisor.ts'
import { childEnvironment, launchAcpProcess } from './process-launcher.ts'
import { serveWaitCommand } from './wait-command.ts'
import { once } from 'node:events'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import type { LaunchOptions } from './process-launcher.ts'
import type { ScopedProject } from './scoped-executor.ts'
import { scopedWorkerWire } from './scoped-executor.ts'
import { readWorkerScope, workerCacheMarker } from './worker-cache-preface.ts'
import type { WorkerActivation } from './worker-cache-scope.ts'

type PreparedLaunch = {
  options: LaunchOptions
  cleanup(): Promise<void>
}
type Prepared = PreparedLaunch & {
  scope: ScopedProject
  store?(sessionId?: string): Promise<boolean>
}
type CacheBoundary = {
  prepare(scope: WorkerActivation): Promise<Prepared>
  prepareWait?(scope: { cwd: string; reportScope: string; environment?: 'tools' | 'clean' }): Promise<Prepared>
  prepareTemporary?(scope: { cwd: string; reportScope: string }): Promise<Prepared>
  purge(homeScope?: string): Promise<void>
}

export function createExecutorServer(options: LaunchOptions, scoped = false, brokerPort?: number,
  prepareProject?: (socket: Socket) => Promise<Prepared>, cache?: CacheBoundary,
  prepareDefault?: () => Promise<PreparedLaunch>) {
  const sockets = new Map<Socket, Promise<void>>()

  async function prepare(socket: Socket, previous: Promise<void>[], disconnected: Promise<void>, independent: () => void) {
    if (cache) {
      const first: unknown = socket.read(1)
      if (!Buffer.isBuffer(first)) throw new Error('invalid_worker_scope')
      if (first[0] === workerCacheMarker) {
        const request = await readWorkerScope(socket, true)
        if ('type' in request) {
          if (request.type === 'wait') {
            // This connection owns no ACP lease or cached HOME. Probes and cache drains
            // must not wait for a potentially hour-long observation to finish.
            independent()
            if (!cache.prepareWait) throw new Error('wait_sandbox_unavailable')
            const prepared = await cache.prepareWait(request)
            try {
              const command = request.environment === 'clean' ? 'umask 022\n' + request.command : request.command
              await serveWaitCommand(socket, prepared.options, command, disconnected)
            }
            finally { await prepared.cleanup() }
            return null
          }
          if (request.type === 'purge') {
            if (!request.homeScope) await Promise.all(previous)
            await cache.purge(request.homeScope)
          }
          socket.end(Buffer.from([2]))
          return null
        }
        const scope = request.activation
        if (!scope && cache.prepareTemporary) return cache.prepareTemporary(request)
        if (!scope || scope.cwd !== request.cwd || scope.reportScope !== request.reportScope) throw new Error('invalid_worker_scope')
        return cache.prepare(scope)
      }
      if (cache.prepareTemporary && !prepareProject) throw new Error('worker_scope_required')
      socket.unshift(first)
    }
    return prepareProject?.(socket)
  }

  async function serve(socket: Socket, previous: Promise<void>[], independent: () => void) {
    if (socket.destroyed) return
    const disconnected = Promise.withResolvers<void>()
    const closed = new Promise<void>((resolve) => socket.once('close', () => {
      disconnected.resolve()
      resolve()
    }))
    socket.once('end', disconnected.resolve)
    socket.write(Buffer.from([1]))
    await Promise.race([disconnected.promise, once(socket, 'readable')])
    if (socket.destroyed) return
    if (socket.readableLength === 0) {
      await Promise.race([closed, Promise.all(previous)])
      return
    }
    const project = await prepare(socket, previous, disconnected.promise, independent)
    if (project === null) return
    let defaultLaunch: PreparedLaunch | undefined
    try {
      if (socket.destroyed) return
      if (project) socket.write(Buffer.from([2]))
      const usage = await acceptUsageProtocol(socket)
      if (!project && prepareDefault) defaultLaunch = await prepareDefault()
      const launch = defaultLaunch?.options ?? project?.options ?? options
      if (launch.workerActivation && !usage) throw new Error('worker_cache_requires_usage_transport')
      const storage = usage ? generationStorage(launch.home ?? childEnvironment(launch).HOME) : undefined
      const worker = launchAcpProcess(launch, true)
      const { input, output } = scopedWorkerWire(scoped ? options.cwd : undefined, brokerPort, project?.scope, launch.workerActivation)
      if (output) {
        output.on('error', () => socket.destroy())
        worker.stdout.pipe(output)
      }
      const stdout = output ?? worker.stdout
      if (usage) {
        await serveExecutorUsage(socket, { ...worker, stdout }, input, storage, disconnected.promise, project?.store)
        return
      }
      worker.stdin.on('error', () => socket.destroy())
      input.on('error', () => {
        process.stderr.write('执行器会话校验失败\n')
        socket.destroy()
      })
      try {
        socket.pipe(input).pipe(worker.stdin)
        stdout.pipe(socket, { end: false })
        await Promise.race([disconnected.promise, worker.closed])
      } finally {
        socket.unpipe(input)
        input.destroy()
        worker.stdin.destroy()
        stdout.unpipe(socket)
        stdout.resume()
        await worker.stop()
      }
    } finally {
      await defaultLaunch?.cleanup()
      await project?.cleanup()
    }
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy())
    const independent = Promise.withResolvers<void>()
    const serving = serve(socket, [...sockets.values()], independent.resolve).catch((error: unknown) => {
      const code = error instanceof Error && /^[a-z0-9_]+$/u.test(error.message) ? error.message
        : error instanceof Error ? error.name : 'unknown'
      process.stderr.write(`执行器连接失败 (${code})\n`)
    }).finally(() => {
      sockets.delete(socket)
      if (!socket.writableEnded) socket.end(() => socket.destroy())
      else if (socket.writableFinished) socket.destroy()
      else socket.once('finish', () => socket.destroy())
    })
    sockets.set(socket, Promise.race([serving, independent.promise]))
  })

  function close() {
    server.close()
    for (const socket of sockets.keys()) socket.destroy()
  }

  return { server, close }
}

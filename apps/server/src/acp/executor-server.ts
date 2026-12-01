import { generationStorage } from '../db/agy-usage-counts.ts'
import { acceptUsageProtocol } from './executor-usage-wire.ts'
import { serveExecutorUsage } from './executor-usage-supervisor.ts'
import { childEnvironment } from './process-launcher.ts'
import { once } from 'node:events'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import type { LaunchOptions } from './process-launcher.ts'
import type { ScopedProject } from './scoped-executor.ts'
import { scopedWorkerInput } from './scoped-executor.ts'
import { launchAcpProcess } from './process-launcher.ts'

export function createExecutorServer(options: LaunchOptions, scoped = false, brokerPort?: number,
  prepareProject?: (socket: Socket) => Promise<{ options: LaunchOptions; scope: ScopedProject; cleanup: () => Promise<void> }>) {
  const sockets = new Map<Socket, Promise<void>>()

  async function serve(socket: Socket, previous: Promise<void>[]) {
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
    const project = await prepareProject?.(socket)
    try {
      if (socket.destroyed) return
      if (project) socket.write(Buffer.from([2]))
      const usage = await acceptUsageProtocol(socket)
      const launch = project?.options ?? options
      const storage = usage ? generationStorage(childEnvironment(launch).HOME) : undefined
      const worker = launchAcpProcess(launch, true)
      const input = scopedWorkerInput(scoped ? options.cwd : undefined, brokerPort, project?.scope)
      if (usage) {
        await serveExecutorUsage(socket, worker, input, storage, disconnected.promise)
        return
      }
      worker.stdin.on('error', () => socket.destroy())
      input.on('error', () => {
        process.stderr.write('执行器会话校验失败\n')
        socket.destroy()
      })
      try {
        socket.pipe(input).pipe(worker.stdin)
        worker.stdout.pipe(socket, { end: false })
        await Promise.race([disconnected.promise, worker.closed])
      } finally {
        socket.unpipe(input)
        input.destroy()
        worker.stdin.destroy()
        worker.stdout.unpipe(socket)
        worker.stdout.resume()
        await worker.stop()
      }
    } finally {
      await project?.cleanup()
    }
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy())
    const serving = serve(socket, [...sockets.values()]).catch((error: unknown) => {
      const code = error instanceof Error && /^[a-z0-9_]+$/u.test(error.message) ? error.message
        : error instanceof Error ? error.name : 'unknown'
      process.stderr.write(`执行器连接失败 (${code})\n`)
    }).finally(() => {
      sockets.delete(socket)
      socket.destroy()
    })
    sockets.set(socket, serving)
  })

  function close() {
    server.close()
    for (const socket of sockets.keys()) socket.destroy()
  }

  return { server, close }
}

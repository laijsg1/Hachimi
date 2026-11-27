import { once } from 'node:events'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import type { LaunchOptions } from './process-launcher.ts'
import { scopedWorkerInput } from './scoped-executor.ts'
import { launchAcpProcess } from './process-launcher.ts'

export function createExecutorServer(options: LaunchOptions, scoped = false, brokerPort?: number) {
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
    const worker = launchAcpProcess(options, true)
    const input = scopedWorkerInput(scoped ? options.cwd : undefined, brokerPort)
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
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('error', () => socket.destroy())
    const serving = serve(socket, [...sockets.values()]).catch(() => {
      process.stderr.write('执行器连接失败\n')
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

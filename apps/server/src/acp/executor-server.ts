import { once } from 'node:events'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import type { LaunchOptions } from './process-launcher.ts'
import { scopedWorkerInput } from './scoped-executor.ts'
import { launchAcpProcess } from './process-launcher.ts'

export function createExecutorServer(options: LaunchOptions, scoped = false, brokerPort?: number) {
  const sockets = new Set<Socket>()
  let tail = Promise.resolve()

  async function serve(socket: Socket) {
    if (socket.destroyed) return
    const disconnected = Promise.withResolvers<boolean>()
    socket.once('end', () => disconnected.resolve(true))
    socket.once('close', () => disconnected.resolve(true))
    socket.write(Buffer.from([1]))
    if (await Promise.race([disconnected.promise, once(socket, 'readable').then(() => false)])) return
    if (socket.destroyed || socket.readableEnded) return
    const worker = launchAcpProcess(options, true)
    const input = scoped ? scopedWorkerInput(options.cwd, brokerPort) : undefined
    worker.stdin.on('error', () => socket.destroy())
    input?.on('error', () => socket.destroy())
    try {
      if (input) socket.pipe(input).pipe(worker.stdin)
      else socket.pipe(worker.stdin)
      worker.stdout.pipe(socket, { end: false })
      await Promise.race([disconnected.promise, worker.closed])
    } finally {
      socket.unpipe(input ?? worker.stdin)
      input?.destroy()
      worker.stdin.destroy()
      worker.stdout.unpipe(socket)
      worker.stdout.resume()
      await worker.stop()
    }
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
    tail = tail.then(() => serve(socket)).catch(() => {
      process.stderr.write('执行器连接失败\n')
    }).finally(() => socket.destroy())
  })

  function close() {
    server.close()
    for (const socket of sockets) socket.destroy()
  }

  return { server, close }
}

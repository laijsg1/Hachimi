import { once } from 'node:events'
import { createConnection, createServer } from 'node:net'
import type { Socket } from 'node:net'

export async function openWorkerLifetime(path: string) {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(path)
  await once(server, 'listening')
  return async () => {
    for (const socket of sockets) socket.end()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
}

export async function waitForWorkerExit(path: string) {
  const socket = createConnection(path)
  try {
    await once(socket, 'close', { signal: AbortSignal.timeout(5000) })
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || !['ENOENT', 'ECONNREFUSED'].includes(String(error.code))) {
      throw error
    }
  } finally {
    socket.destroy()
  }
}

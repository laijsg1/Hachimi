import { once } from 'node:events'
import { createConnection } from 'node:net'

async function connectExecutor(path: string) {
  const socket = createConnection(path)
  socket.on('error', () => socket.destroy())
  try {
    await once(socket, 'readable', { signal: AbortSignal.timeout(10000) })
    const version: unknown = socket.read(1)
    if (!Buffer.isBuffer(version) || version[0] !== 1) throw new Error('执行器未就绪')
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

export async function waitForExecutor(path: string) {
  const executor = await launchSocketExecutor(path)
  await executor.stop()
}

export async function launchSocketExecutor(path: string) {
  const socket = await connectExecutor(path)
  const closed = new Promise<{ code: null; signal: null }>((resolve) => {
    socket.once('close', () => resolve({ code: null, signal: null }))
  })
  return {
    stdin: socket,
    stdout: socket,
    closed,
    async stop() {
      socket.end()
      socket.resume()
      await closed
    },
  }
}

import { once } from 'node:events'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'

const width = 32
const height = 18
const screenName = Buffer.from('Hachimi test screen')
const init = Buffer.alloc(24 + screenName.length)
init.writeUInt16BE(width, 0)
init.writeUInt16BE(height, 2)
init.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16], 4)
init.writeUInt32BE(screenName.length, 20)
screenName.copy(init, 24)
const frame = Buffer.alloc(16 + width * height * 4)
frame.writeUInt16BE(1, 2)
frame.writeUInt16BE(width, 8)
frame.writeUInt16BE(height, 10)
for (let offset = 16; offset < frame.length; offset += 4) frame.set([132, 104, 82, 0], offset)

export async function startRfbScreen() {
  const peers = new Set<Socket>()
  const server = createServer((socket) => {
    peers.add(socket)
    socket.once('close', () => peers.delete(socket))
    socket.on('error', () => socket.destroy())
    const replies = [Buffer.from([1, 1]), Buffer.alloc(4), init]
    const lengths = [12, 1, 1]
    let buffered = Buffer.alloc(0)
    let sentFrame = false
    socket.on('data', (chunk) => {
      if (!lengths.length) {
        if (!sentFrame) {
          sentFrame = true
          socket.write(frame)
        }
        return
      }
      buffered = Buffer.concat([buffered, chunk])
      while (lengths[0] !== undefined && buffered.length >= lengths[0]) {
        buffered = buffered.subarray(lengths.shift())
        socket.write(replies.shift() ?? Buffer.alloc(0))
      }
    })
    socket.write('RFB 003.008\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('RFB fixture did not listen')
  return {
    port: address.port,
    async close() {
      for (const socket of peers) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

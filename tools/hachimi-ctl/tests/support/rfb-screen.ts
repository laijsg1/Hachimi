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
function pixelFrame(rgb: readonly number[]) {
  const frame = Buffer.alloc(16 + width * height * 4)
  frame.writeUInt16BE(1, 2)
  frame.writeUInt16BE(width, 8)
  frame.writeUInt16BE(height, 10)
  for (let offset = 16; offset < frame.length; offset += 4) frame.set(rgb, offset)
  return frame
}

type InputFrame =
  | { type: 'key'; down: boolean; keysym: number }
  | { type: 'pointer'; buttons: number; x: number; y: number }

type Connection = { inputs: InputFrame[]; updates: number; closed: boolean; protocolError?: number }

function frameLength(bytes: Buffer) {
  switch (bytes[0]) {
    case 0: return 20
    case 2: return bytes.length >= 4 ? 4 + 4 * bytes.readUInt16BE(2) : 0
    case 3: return 10
    case 4: return 8
    case 5: return 6
    case 6: return bytes.length >= 8 ? 8 + Math.abs(bytes.readInt32BE(4)) : 0
    default: return -1
  }
}

export async function startRfbScreen() {
  const peers = new Set<Socket>()
  const pending = new Map<Socket, () => void>()
  let frame = pixelFrame([132, 104, 82])
  const connections: Connection[] = []
  const server = createServer((socket) => {
    peers.add(socket)
    const connection: Connection = { inputs: [], updates: 0, closed: false }
    connections.push(connection)
    socket.once('close', () => {
      peers.delete(socket)
      pending.delete(socket)
      connection.closed = true
    })
    socket.on('error', () => socket.destroy())
    const replies = [Buffer.from([1, 1]), Buffer.alloc(4), init]
    const lengths = [12, 1, 1]
    let buffered = Buffer.alloc(0)
    let displayed: Buffer | undefined
    const sendFrame = () => {
      displayed = frame
      socket.write(frame)
    }
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk])
      while (lengths[0] !== undefined && buffered.length >= lengths[0]) {
        buffered = buffered.subarray(lengths.shift())
        socket.write(replies.shift() ?? Buffer.alloc(0))
      }
      while (!lengths.length && buffered.length) {
        const size = frameLength(buffered)
        if (size < 0) {
          connection.protocolError = buffered[0]
          socket.destroy()
          return
        }
        if (size === 0 || buffered.length < size) return
        switch (buffered[0]) {
          case 3:
            connection.updates++
            if (buffered[1] === 0 || displayed !== frame) {
              pending.delete(socket)
              sendFrame()
            } else pending.set(socket, sendFrame)
            break
          case 4:
            connection.inputs.push({ type: 'key', down: buffered[1] === 1, keysym: buffered.readUInt32BE(4) })
            break
          case 5:
            connection.inputs.push({ type: 'pointer', buttons: buffered[1]!, x: buffered.readUInt16BE(2), y: buffered.readUInt16BE(4) })
            break
        }
        buffered = buffered.subarray(size)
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
    connections,
    paint(rgb: readonly number[]) {
      frame = pixelFrame(rgb)
      for (const sendFrame of pending.values()) sendFrame()
      pending.clear()
    },
    async close() {
      for (const socket of peers) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import type { UpstreamConnectResult } from './upstream.ts'
import type {
  WorkerWebSocket,
  WorkerWebSocketCloseEvent,
  WorkerWebSocketMessageEvent,
} from './worker-types.ts'

const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const maxMessageBytes = 4 * 1024 * 1024

function computeAccept(key: string): string {
  return createHash('sha1').update(key + wsGuid).digest('base64')
}

function encodeFrame(opcode: number, payload: Uint8Array, masked: boolean): Buffer {
  const len = payload.byteLength
  let headerLen = 2
  if (len >= 126 && len <= 65535) headerLen += 2
  else if (len > 65535) headerLen += 8
  const maskLen = masked ? 4 : 0
  const frame = Buffer.allocUnsafe(headerLen + maskLen + len)

  frame[0] = 0x80 | (opcode & 0x0f)
  const maskBit = masked ? 0x80 : 0
  if (len <= 125) {
    frame[1] = maskBit | len
  } else if (len <= 65535) {
    frame[1] = maskBit | 126
    frame.writeUInt16BE(len, 2)
  } else {
    frame[1] = maskBit | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
  }

  if (masked) {
    const mask = randomBytes(4)
    mask.copy(frame, headerLen)
    const offset = headerLen + 4
    for (let i = 0; i < len; i += 1) {
      frame[offset + i] = payload[i]! ^ mask[i % 4]!
    }
  } else {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(frame, headerLen)
  }
  return frame
}

function wrapSocket(socket: Duplex, initialHead: Buffer, isClient: boolean): WorkerWebSocket {
  const messageListeners = new Set<(event: WorkerWebSocketMessageEvent) => void>()
  const closeListeners = new Set<(event: WorkerWebSocketCloseEvent) => void>()
  const errorListeners = new Set<(event: unknown) => void>()

  let accepted = false
  let closed = false
  let buffer: Buffer = Buffer.alloc(0)
  let fragmentOpcode: number | null = null
  let fragments: Buffer[] = []
  let fragmentBytes = 0
  const queuedEvents: Array<() => void> = []

  function dispatchOrQueue(fn: () => void) {
    if (accepted) fn()
    else queuedEvents.push(fn)
  }

  function emitClose(code = 1000, reason = '') {
    if (closed) return
    closed = true
    socket.destroy()
    dispatchOrQueue(() => {
      for (const listener of closeListeners) listener({ code, reason })
    })
  }

  function emitError(err: unknown) {
    dispatchOrQueue(() => {
      for (const listener of errorListeners) listener(err)
    })
    emitClose(1006)
  }

  function emitMessage(data: string | Uint8Array) {
    dispatchOrQueue(() => {
      for (const listener of messageListeners) listener({ data })
    })
  }

  function sendFrame(opcode: number, payload: Uint8Array) {
    if (closed || socket.destroyed) return
    socket.write(encodeFrame(opcode, payload, isClient))
  }

  function processBuffer() {
    while (buffer.byteLength >= 2 && !closed) {
      const first = buffer[0]!
      const second = buffer[1]!
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let payloadLen = second & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (buffer.byteLength < offset + 2) return
        payloadLen = buffer.readUInt16BE(offset)
        offset += 2
      } else if (payloadLen === 127) {
        if (buffer.byteLength < offset + 8) return
        const bigLen = buffer.readBigUInt64BE(offset)
        if (bigLen > BigInt(maxMessageBytes)) {
          emitClose(1009, 'message_too_big')
          return
        }
        payloadLen = Number(bigLen)
        offset += 8
      }

      if (payloadLen > maxMessageBytes) {
        emitClose(1009, 'message_too_big')
        return
      }

      const maskOffset = offset
      if (masked) offset += 4
      if (buffer.byteLength < offset + payloadLen) return

      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen))
      if (masked) {
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = payload[i]! ^ buffer[maskOffset + (i % 4)]!
        }
      }
      buffer = buffer.subarray(offset + payloadLen)

      if (opcode === 0x8) {
        const code = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1000
        if (!closed && !socket.destroyed) {
          const closePayload = Buffer.alloc(2)
          closePayload.writeUInt16BE(1000, 0)
          sendFrame(0x8, closePayload)
        }
        emitClose(code)
        return
      }
      if (opcode === 0x9) {
        sendFrame(0xA, payload)
        continue
      }
      if (opcode === 0xA) continue

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          emitMessage(opcode === 0x1 ? payload.toString('utf8') : new Uint8Array(payload))
        } else {
          fragmentOpcode = opcode
          fragments = [payload]
          fragmentBytes = payload.byteLength
        }
      } else if (opcode === 0x0 && fragmentOpcode !== null) {
        fragmentBytes += payload.byteLength
        if (fragmentBytes > maxMessageBytes) {
          emitClose(1009, 'message_too_big')
          return
        }
        fragments.push(payload)
        if (fin) {
          const full = Buffer.concat(fragments, fragmentBytes)
          const op = fragmentOpcode
          fragmentOpcode = null
          fragments = []
          fragmentBytes = 0
          emitMessage(op === 0x1 ? full.toString('utf8') : new Uint8Array(full))
        }
      }
    }
  }

  function onData(chunk: Buffer) {
    if (closed) return
    buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk])
    processBuffer()
  }

  socket.on('data', onData)
  socket.on('error', (err) => emitError(err))
  socket.once('close', () => emitClose(1000))
  socket.once('end', () => emitClose(1000))

  if (initialHead.byteLength > 0) {
    onData(initialHead)
  }

  return {
    accept() {
      if (accepted) return
      accepted = true
      for (const fn of queuedEvents.splice(0)) fn()
    },
    send(data) {
      if (closed || socket.destroyed) return
      if (typeof data === 'string') {
        sendFrame(0x1, Buffer.from(data, 'utf8'))
      } else if (data instanceof ArrayBuffer) {
        sendFrame(0x2, new Uint8Array(data))
      } else {
        sendFrame(0x2, new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      }
    },
    close(code = 1000) {
      if (closed) return
      if (!socket.destroyed) {
        const payload = Buffer.alloc(2)
        payload.writeUInt16BE(code >= 1000 && code <= 4999 ? code : 1000, 0)
        try { sendFrame(0x8, payload) } catch { /* Ignore write errors on close. */ }
      }
      emitClose(code)
    },
    addEventListener(type: string, listener: ((event: never) => void)) {
      if (type === 'message') messageListeners.add(listener as (event: WorkerWebSocketMessageEvent) => void)
      else if (type === 'close') closeListeners.add(listener as (event: WorkerWebSocketCloseEvent) => void)
      else if (type === 'error') errorListeners.add(listener as (event: unknown) => void)
    },
  }
}

export function acceptNodeWebSocket(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): WorkerWebSocket | null {
  const key = request.headers['sec-websocket-key']
  const version = request.headers['sec-websocket-version']
  if (typeof key !== 'string' || !key.trim() || version !== '13') return null

  const accept = computeAccept(key.trim())
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\n` +
    `Upgrade: websocket\r\n` +
    `Connection: Upgrade\r\n` +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  )
  return wrapSocket(socket, head, false)
}

export function connectNodeWebSocket(
  url: string,
  headers: Record<string, string>,
): Promise<UpstreamConnectResult> {
  const target = new URL(url.replace(/^wss:/iu, 'https:').replace(/^ws:/iu, 'http:'))
  const key = randomBytes(16).toString('base64')
  const expectedAccept = computeAccept(key)
  const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest

  return new Promise((resolve, reject) => {
    const req = requestFn(target, {
      method: 'GET',
      headers: {
        ...headers,
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': key,
        'sec-websocket-version': '13',
      },
    })

    req.once('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy()
        resolve({ status: 502, webSocket: null })
        return
      }
      resolve({ status: 101, webSocket: wrapSocket(socket, head, true) })
    })

    req.once('response', (res) => {
      res.resume()
      resolve({ status: res.statusCode ?? 502, webSocket: null })
    })

    req.once('error', (err) => reject(err))
    req.end()
  })
}

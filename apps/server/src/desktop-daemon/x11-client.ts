import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const x11WindowType = 33
const x11StringType = 31
const maxPropertyBytes = 64 * 1024
const defaultRequestTimeoutMs = 5_000

export interface X11WindowController {
  readonly available: boolean
  getClientList(): Promise<number[]>
  getActiveWindow(): Promise<number | null>
  getSupportingWmCheck(): Promise<number | null>
  getWindowTitle(xid: number): Promise<string>
  getTransientFor(xid: number): Promise<number | null>
  close(): void
}

type XauthRecord = {
  family: number
  address: Buffer
  number: string
  name: string
  data: Buffer
}

type PendingRequest = {
  resolve: (reply: Buffer) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function parseDisplayNumber(display: string | undefined): number | null {
  if (!display) return null
  const match = /^(?:unix\/)?(?::|localhost:)(\d+)(?:\.\d+)?$/u.exec(display.trim())
  if (!match?.[1]) return null
  const num = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(num) && num >= 0 ? num : null
}

function pad4(length: number): number {
  return (4 - (length % 4)) % 4
}

function parseXauthorityBuffer(buf: Buffer): XauthRecord[] {
  const entries: XauthRecord[] = []
  let offset = 0
  while (offset + 2 <= buf.length) {
    const family = buf.readUInt16BE(offset)
    offset += 2
    const readCounted = (): Buffer | null => {
      if (offset + 2 > buf.length) return null
      const len = buf.readUInt16BE(offset)
      offset += 2
      if (offset + len > buf.length) return null
      const slice = buf.subarray(offset, offset + len)
      offset += len
      return slice
    }
    const address = readCounted()
    const numBuf = readCounted()
    const nameBuf = readCounted()
    const data = readCounted()
    if (!address || !numBuf || !nameBuf || !data) break
    entries.push({
      family,
      address,
      number: numBuf.toString('utf8'),
      name: nameBuf.toString('utf8'),
      data,
    })
  }
  return entries
}

export async function readXauthorityCookie(
  displayNumber: number,
  options: { xauthorityPath?: string; hostname?: string } = {},
): Promise<{ name: string; data: Buffer } | null> {
  const authPath = options.xauthorityPath ?? process.env.XAUTHORITY ?? path.join(os.homedir(), '.Xauthority')
  let raw: Buffer
  try {
    raw = await fs.readFile(authPath)
  } catch {
    return null
  }
  const hostname = options.hostname ?? os.hostname()
  const displayStr = String(displayNumber)
  const records = parseXauthorityBuffer(raw).filter((entry) => entry.name === 'MIT-MAGIC-COOKIE-1')

  const exactLocal = records.find((entry) =>
    entry.family === 256 && entry.address.toString('utf8') === hostname && entry.number === displayStr)
  if (exactLocal) return { name: exactLocal.name, data: exactLocal.data }

  const familyWild = records.find((entry) => entry.family === 65535 && entry.number === displayStr)
  if (familyWild) return { name: familyWild.name, data: familyWild.data }

  return null
}

function buildSetupPacket(auth: { name: string; data: Buffer } | null): Buffer {
  const nameBuf = auth ? Buffer.from(auth.name, 'ascii') : Buffer.alloc(0)
  const dataBuf = auth ? auth.data : Buffer.alloc(0)
  const namePad = pad4(nameBuf.length)
  const dataPad = pad4(dataBuf.length)
  const packet = Buffer.alloc(12 + nameBuf.length + namePad + dataBuf.length + dataPad)
  packet[0] = 0x6c // 'l' little-endian
  packet.writeUInt16LE(11, 2) // major version 11
  packet.writeUInt16LE(0, 4) // minor version 0
  packet.writeUInt16LE(nameBuf.length, 6)
  packet.writeUInt16LE(dataBuf.length, 8)
  nameBuf.copy(packet, 12)
  dataBuf.copy(packet, 12 + nameBuf.length + namePad)
  return packet
}

function buildInternAtomRequest(name: string, onlyIfExists = false): Buffer {
  const nameBuf = Buffer.from(name, 'utf8')
  const totalLen = 8 + nameBuf.length + pad4(nameBuf.length)
  const req = Buffer.alloc(totalLen)
  req[0] = 16 // InternAtom
  req[1] = onlyIfExists ? 1 : 0
  req.writeUInt16LE(totalLen / 4, 2)
  req.writeUInt16LE(nameBuf.length, 4)
  nameBuf.copy(req, 8)
  return req
}

function buildGetPropertyRequest(
  windowId: number,
  propertyAtom: number,
  typeAtom: number,
  longOffset: number,
  longLength: number,
): Buffer {
  const req = Buffer.alloc(24)
  req[0] = 20 // GetProperty
  req[1] = 0 // delete = false
  req.writeUInt16LE(6, 2) // 6 * 4 = 24 bytes
  req.writeUInt32LE(windowId >>> 0, 4)
  req.writeUInt32LE(propertyAtom >>> 0, 8)
  req.writeUInt32LE(typeAtom >>> 0, 12)
  req.writeUInt32LE(longOffset >>> 0, 16)
  req.writeUInt32LE(longLength >>> 0, 20)
  return req
}

class PureNodeX11Connection {
  private socket: net.Socket | null = null
  private recvBuf: Buffer = Buffer.alloc(0)
  private rootWindow = 0
  private seq = 0
  private connected = false
  private connecting: Promise<void> | null = null
  private readonly pending = new Map<number, PendingRequest>()
  private readonly atoms = new Map<string, number>()
  private readonly socketPath: string
  private readonly displayNumber: number
  private readonly xauthorityPath?: string
  private readonly requestTimeoutMs: number
  private closed = false

  constructor(options: {
    displayNumber: number
    socketPath?: string
    xauthorityPath?: string
    requestTimeoutMs?: number
  }) {
    this.displayNumber = options.displayNumber
    this.socketPath = options.socketPath ?? `/tmp/.X11-unix/X${options.displayNumber}`
    this.xauthorityPath = options.xauthorityPath
    this.requestTimeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs
  }

  private resetConnection(reason: Error) {
    this.connected = false
    this.atoms.clear()
    this.recvBuf = Buffer.alloc(0)
    this.seq = 0
    this.rootWindow = 0
    for (const [key, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      this.pending.delete(key)
      entry.reject(reason)
    }
    if (this.socket) {
      this.socket.removeAllListeners()
      this.socket.destroy()
      this.socket = null
    }
  }

  async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error('x11_client_closed')
    if (this.connected && this.socket && !this.socket.destroyed) return
    if (this.connecting) return this.connecting
    this.connecting = this.connectOnce().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  private async connectOnce(): Promise<void> {
    const auth = await readXauthorityCookie(this.displayNumber, { xauthorityPath: this.xauthorityPath })
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ path: this.socketPath })
      let settled = false
      let handshakeBuf: Buffer = Buffer.alloc(0)
      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        sock.destroy()
        reject(new Error('x11_handshake_timeout'))
      }, this.requestTimeoutMs)

      const fail = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        sock.destroy()
        reject(err)
      }

      sock.on('error', fail)
      sock.on('close', () => {
        if (!settled) fail(new Error('x11_closed_during_handshake'))
      })

      sock.on('connect', () => {
        sock.write(buildSetupPacket(auth))
      })

      const onHandshakeData = (chunk: Buffer) => {
        handshakeBuf = handshakeBuf.length === 0 ? chunk : Buffer.concat([handshakeBuf, chunk])
        if (handshakeBuf.length < 8) return
        const status = handshakeBuf[0]
        const extraWords = handshakeBuf.readUInt16LE(6)
        const totalBytes = 8 + extraWords * 4
        if (handshakeBuf.length < totalBytes) return

        const setupPayload = handshakeBuf.subarray(0, totalBytes)
        const remainder = handshakeBuf.subarray(totalBytes)
        sock.removeListener('data', onHandshakeData)

        if (status !== 1) {
          const reasonLen = setupPayload[1] ?? 0
          const reason = setupPayload.subarray(8, 8 + reasonLen).toString('utf8')
          fail(new Error(`x11_setup_failed_${status}:${reason}`))
          return
        }

        // Parse X11 Connection Setup Success (little-endian):
        // bytes 0..7: header; 8..39: fixed fields (vendorLen @ 24, numFormats @ 29)
        if (setupPayload.length < 40) return fail(new Error('x11_setup_truncated'))
        const vendorLen = setupPayload.readUInt16LE(24)
        const numFormats = setupPayload[29] ?? 0
        const vendorOffset = 40
        const formatOffset = vendorOffset + vendorLen + pad4(vendorLen)
        const screenOffset = formatOffset + numFormats * 8
        if (screenOffset + 4 > setupPayload.length) {
          fail(new Error('x11_setup_truncated_screen'))
          return
        }
        this.rootWindow = setupPayload.readUInt32LE(screenOffset)
        this.socket = sock
        this.connected = true
        this.seq = 0
        this.atoms.clear()
        this.recvBuf = Buffer.alloc(0)

        settled = true
        clearTimeout(timeout)

        sock.removeAllListeners('error')
        sock.removeAllListeners('close')
        sock.on('data', (data) => this.onData(data))
        sock.on('error', (err) => this.resetConnection(err))
        sock.on('close', () => this.resetConnection(new Error('x11_socket_closed')))
        if (remainder.length > 0) this.onData(remainder)
        resolve()
      }

      sock.on('data', onHandshakeData)
    })
  }

  private onData(chunk: Buffer) {
    this.recvBuf = this.recvBuf.length === 0 ? chunk : Buffer.concat([this.recvBuf, chunk])
    while (this.recvBuf.length >= 32) {
      const code = this.recvBuf[0]!
      const eventType = code & 0x7f
      let packetLength = 32
      if (code === 1) {
        // Standard X11 Reply: 32 + replyLength * 4
        const replyWords = this.recvBuf.readUInt32LE(4)
        packetLength = 32 + replyWords * 4
      } else if (code === 0) {
        // Error: always 32 bytes
        packetLength = 32
      } else if (eventType === 35) {
        // XGE Generic Event (type 35): 32 + additionalLength * 4
        const extraWords = this.recvBuf.readUInt32LE(4)
        packetLength = 32 + extraWords * 4
      } else {
        // Standard X11 Event: 32 bytes
        packetLength = 32
      }

      if (this.recvBuf.length < packetLength) break
      const packet = this.recvBuf.subarray(0, packetLength)
      this.recvBuf = this.recvBuf.subarray(packetLength)

      if (code === 1 || code === 0) {
        const replySeq = packet.readUInt16LE(2)
        const pending = this.pending.get(replySeq)
        if (!pending) continue
        this.pending.delete(replySeq)
        clearTimeout(pending.timer)
        if (code === 0) {
          const errorCode = packet[1]
          const majorOpcode = packet[10]
          pending.reject(new Error(`x11_error_${errorCode}_op_${majorOpcode}`))
        } else {
          pending.resolve(packet)
        }
      }
      // Events (including XGE type 35) are safely framed and skipped.
    }
  }

  private async sendRequest(payload: Buffer): Promise<Buffer> {
    await this.ensureConnected()
    const sock = this.socket
    if (!sock || sock.destroyed) throw new Error('x11_not_connected')
    this.seq = (this.seq + 1) & 0xffff
    const requestSeq = this.seq
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestSeq)
        reject(new Error('x11_request_timeout'))
      }, this.requestTimeoutMs)
      this.pending.set(requestSeq, { resolve, reject, timer })
      sock.write(payload, (err) => {
        if (!err) return
        const entry = this.pending.get(requestSeq)
        if (entry) {
          clearTimeout(entry.timer)
          this.pending.delete(requestSeq)
        }
        reject(err)
      })
    })
  }

  async internAtom(name: string): Promise<number> {
    await this.ensureConnected()
    const cached = this.atoms.get(name)
    if (cached !== undefined) return cached
    const reply = await this.sendRequest(buildInternAtomRequest(name, false))
    const atom = reply.readUInt32LE(8)
    if (atom > 0) this.atoms.set(name, atom)
    return atom
  }

  async getProperty(
    windowId: number,
    propertyAtom: number,
    typeAtom = 0,
  ): Promise<{ format: number; type: number; value: Buffer }> {
    const chunks: Buffer[] = []
    let longOffset = 0
    let totalBytes = 0
    let format = 0
    let type = 0

    for (;;) {
      const remainingBytes = maxPropertyBytes - totalBytes
      if (remainingBytes <= 0) break
      const longLength = Math.max(1, Math.min(4096, Math.ceil(remainingBytes / 4)))
      const reply = await this.sendRequest(
        buildGetPropertyRequest(windowId, propertyAtom, typeAtom, longOffset, longLength),
      )
      format = reply[1] ?? 0
      type = reply.readUInt32LE(8)
      const bytesAfter = reply.readUInt32LE(12)
      const valueLenUnits = reply.readUInt32LE(16)
      const unitBytes = format === 8 ? 1 : format === 16 ? 2 : format === 32 ? 4 : 0
      const chunkBytes = Math.min(valueLenUnits * unitBytes, Math.max(0, reply.length - 32))
      if (chunkBytes > 0) {
        chunks.push(reply.subarray(32, 32 + chunkBytes))
        totalBytes += chunkBytes
      }
      if (totalBytes + bytesAfter > maxPropertyBytes) throw new Error('x11_property_too_large')
      if (bytesAfter === 0 || chunkBytes === 0) break
      longOffset += Math.ceil(chunkBytes / 4)
    }

    return {
      format,
      type,
      value: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks),
    }
  }

  getRootWindow(): number {
    return this.rootWindow
  }

  close() {
    this.closed = true
    this.resetConnection(new Error('x11_client_closed'))
  }
}

export function createX11Client(options: {
  display?: string
  socketPath?: string
  xauthorityPath?: string
  requestTimeoutMs?: number
} = {}): X11WindowController {
  const displayNumber = parseDisplayNumber(options.display ?? process.env.DISPLAY)
  if (displayNumber === null && !options.socketPath) {
    return {
      available: false,
      async getClientList() { return [] },
      async getActiveWindow() { return null },
      async getSupportingWmCheck() { return null },
      async getWindowTitle() { return '' },
      async getTransientFor() { return null },
      close() {},
    }
  }

  const conn = new PureNodeX11Connection({
    displayNumber: displayNumber ?? 0,
    socketPath: options.socketPath,
    xauthorityPath: options.xauthorityPath,
    requestTimeoutMs: options.requestTimeoutMs,
  })

  return {
    available: true,
    async getClientList() {
      await conn.ensureConnected()
      const atom = await conn.internAtom('_NET_CLIENT_LIST')
      const prop = await conn.getProperty(conn.getRootWindow(), atom, x11WindowType)
      if (prop.type !== x11WindowType || prop.format !== 32) return []
      const count = Math.floor(prop.value.length / 4)
      const xids: number[] = []
      for (let i = 0; i < count; i += 1) {
        const xid = prop.value.readUInt32LE(i * 4)
        if (xid > 0) xids.push(xid)
      }
      return xids
    },
    async getActiveWindow() {
      await conn.ensureConnected()
      const atom = await conn.internAtom('_NET_ACTIVE_WINDOW')
      const prop = await conn.getProperty(conn.getRootWindow(), atom, x11WindowType)
      if (prop.type !== x11WindowType || prop.format !== 32 || prop.value.length < 4) return null
      const xid = prop.value.readUInt32LE(0)
      return xid > 0 ? xid : null
    },
    async getSupportingWmCheck() {
      await conn.ensureConnected()
      const atom = await conn.internAtom('_NET_SUPPORTING_WM_CHECK')
      const prop = await conn.getProperty(conn.getRootWindow(), atom, x11WindowType)
      if (prop.type !== x11WindowType || prop.format !== 32 || prop.value.length < 4) return null
      const xid = prop.value.readUInt32LE(0)
      return xid > 0 ? xid : null
    },
    async getWindowTitle(xid: number) {
      await conn.ensureConnected()
      const netWmName = await conn.internAtom('_NET_WM_NAME')
      const utf8String = await conn.internAtom('UTF8_STRING')
      try {
        const utf8 = await conn.getProperty(xid, netWmName, utf8String)
        if (utf8.format === 8 && utf8.value.length > 0 && (utf8.type === utf8String || utf8.type === x11StringType)) {
          return utf8.value.toString('utf8')
        }
      } catch {
        // Window may have closed or lacks _NET_WM_NAME; fall back to WM_NAME.
      }
      const wmName = await conn.internAtom('WM_NAME')
      try {
        const legacy = await conn.getProperty(xid, wmName, 0)
        if (legacy.format === 8 && legacy.value.length > 0 && (legacy.type === utf8String || legacy.type === x11StringType)) {
          return legacy.type === utf8String ? legacy.value.toString('utf8') : legacy.value.toString('latin1')
        }
      } catch {
        return ''
      }
      return ''
    },
    async getTransientFor(xid: number) {
      await conn.ensureConnected()
      const atom = await conn.internAtom('WM_TRANSIENT_FOR')
      const prop = await conn.getProperty(xid, atom, x11WindowType)
      if (!prop.type) return null
      if (prop.type !== x11WindowType || prop.format !== 32 || prop.value.length !== 4) throw new Error('ambiguous_transient')
      return prop.value.readUInt32LE(0)
    },
    close() {
      conn.close()
    },
  }
}

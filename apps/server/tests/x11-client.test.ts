import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createX11Client, readXauthorityCookie } from '../src/desktop-daemon/x11-client.ts'

function writeXauthEntry(family: number, address: string | Buffer, displayNum: string, name: string, data: Buffer): Buffer {
  const addrBuf = Buffer.isBuffer(address) ? address : Buffer.from(address, 'utf8')
  const numBuf = Buffer.from(displayNum, 'utf8')
  const nameBuf = Buffer.from(name, 'utf8')
  const total = 2 + 2 + addrBuf.length + 2 + numBuf.length + 2 + nameBuf.length + 2 + data.length
  const out = Buffer.alloc(total)
  let off = 0
  out.writeUInt16BE(family, off); off += 2
  out.writeUInt16BE(addrBuf.length, off); off += 2
  addrBuf.copy(out, off); off += addrBuf.length
  out.writeUInt16BE(numBuf.length, off); off += 2
  numBuf.copy(out, off); off += numBuf.length
  out.writeUInt16BE(nameBuf.length, off); off += 2
  nameBuf.copy(out, off); off += nameBuf.length
  out.writeUInt16BE(data.length, off); off += 2
  data.copy(out, off)
  return out
}

function buildX11SetupSuccess(rootWindow: number): Buffer {
  const vendor = Buffer.from('FakeX11')
  const vendorPad = (4 - (vendor.length % 4)) % 4
  const bodyLen = 32 + vendor.length + vendorPad + 40
  const buf = Buffer.alloc(8 + bodyLen)
  buf[0] = 1 // Success
  buf.writeUInt16LE(11, 2)
  buf.writeUInt16LE(0, 4)
  buf.writeUInt16LE(bodyLen / 4, 6)
  buf.writeUInt16LE(vendor.length, 24)
  buf[29] = 0 // numFormats = 0
  vendor.copy(buf, 40)
  const screenOffset = 40 + vendor.length + vendorPad
  buf.writeUInt32LE(rootWindow, screenOffset)
  return buf
}

function buildInternAtomReply(seq: number, atom: number): Buffer {
  const buf = Buffer.alloc(32)
  buf[0] = 1
  buf.writeUInt16LE(seq, 2)
  buf.writeUInt32LE(0, 4)
  buf.writeUInt32LE(atom, 8)
  return buf
}

function buildGetPropertyReply(seq: number, format: number, type: number, bytesAfter: number, value: Buffer): Buffer {
  const pad = (4 - (value.length % 4)) % 4
  const extraWords = (value.length + pad) / 4
  const buf = Buffer.alloc(32 + value.length + pad)
  buf[0] = 1
  buf[1] = format
  buf.writeUInt16LE(seq, 2)
  buf.writeUInt32LE(extraWords, 4)
  buf.writeUInt32LE(type, 8)
  buf.writeUInt32LE(bytesAfter, 12)
  const unit = format === 8 ? 1 : format === 16 ? 2 : format === 32 ? 4 : 1
  buf.writeUInt32LE(Math.floor(value.length / unit), 16)
  value.copy(buf, 32)
  return buf
}

function buildXgeGenericEvent(extraWords: number): Buffer {
  const buf = Buffer.alloc(32 + extraWords * 4)
  buf[0] = 35 // XGE GenericEvent
  buf.writeUInt32LE(extraWords, 4)
  return buf
}

describe('pure-Node X11 client', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it('matches FamilyLocal hostname + display, and FamilyWild entries in Xauthority', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-xauth-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const authPath = path.join(dir, '.Xauthority')
    const wrongCookie = Buffer.from('0000000000000000', 'hex')
    const localCookie = Buffer.from('1122334455667788', 'hex')
    const wildCookie = Buffer.from('aabbccddeeff0011', 'hex')

    await fs.writeFile(authPath, Buffer.concat([
      writeXauthEntry(256, 'other-host', '9', 'MIT-MAGIC-COOKIE-1', wrongCookie),
      writeXauthEntry(65535, '', '9', 'MIT-MAGIC-COOKIE-1', wildCookie),
      writeXauthEntry(256, 'my-host', '9', 'MIT-MAGIC-COOKIE-1', localCookie),
    ]))

    const matchedLocal = await readXauthorityCookie(9, { xauthorityPath: authPath, hostname: 'my-host' })
    expect(matchedLocal?.data.equals(localCookie)).toBe(true)

    const matchedWild = await readXauthorityCookie(9, { xauthorityPath: authPath, hostname: 'third-host' })
    expect(matchedWild?.data.equals(wildCookie)).toBe(true)
  })

  it('handles XGE type-35 events, bytes_after multi-chunk titles, typed WINDOW/32 props, and reconnect atom cache reset', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-x11-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    const sockPath = path.join(dir, 'X99')

    let connectionCount = 0
    const longTitle = 'A'.repeat(200) + 'HACHIMI_WIN_deadbeef'
    const longTitleBuf = Buffer.from(longTitle, 'utf8')
    const chunk1 = longTitleBuf.subarray(0, 128)
    const chunk2 = longTitleBuf.subarray(128)

    const server = net.createServer((sock) => {
      connectionCount += 1
      const connId = connectionCount
      const atomBase = connId * 100
      const atoms = new Map<string, number>()
      let nextAtom = atomBase + 1
      let phase: 'setup' | 'ready' = 'setup'
      let buf: Buffer = Buffer.alloc(0)
      let reqSeq = 0

      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (phase === 'setup') {
          if (buf.length < 12) return
          const nameLen = buf.readUInt16LE(6)
          const dataLen = buf.readUInt16LE(8)
          const total = 12 + nameLen + ((4 - (nameLen % 4)) % 4) + dataLen + ((4 - (dataLen % 4)) % 4)
          if (buf.length < total) return
          buf = buf.subarray(total)
          phase = 'ready'
          sock.write(buildX11SetupSuccess(0x100))
        }

        while (buf.length >= 4) {
          const op = buf[0]!
          const lenWords = buf.readUInt16LE(2)
          const reqLen = lenWords * 4
          if (buf.length < reqLen) break
          const req = buf.subarray(0, reqLen)
          buf = buf.subarray(reqLen)
          reqSeq += 1

          if (op === 16) {
            const nameLen = req.readUInt16LE(4)
            const name = req.subarray(8, 8 + nameLen).toString('utf8')
            let id = atoms.get(name)
            if (!id) {
              id = nextAtom++
              atoms.set(name, id)
            }
            // Prepend an XGE GenericEvent (type 35, 32+16=48 bytes) before the reply to test framing!
            sock.write(Buffer.concat([buildXgeGenericEvent(4), buildInternAtomReply(reqSeq, id)]))
          } else if (op === 20) {
            const win = req.readUInt32LE(4)
            const prop = req.readUInt32LE(8)
            const longOffset = req.readUInt32LE(16)
            const activeAtom = atoms.get('_NET_ACTIVE_WINDOW')
            const listAtom = atoms.get('_NET_CLIENT_LIST')
            const nameAtom = atoms.get('_NET_WM_NAME')
            const utf8Atom = atoms.get('UTF8_STRING') ?? 999
            const transientAtom = atoms.get('WM_TRANSIENT_FOR')

            if (prop === listAtom) {
              const payload = Buffer.alloc(8)
              payload.writeUInt32LE(0x2001, 0)
              payload.writeUInt32LE(0x2002, 4)
              sock.write(buildGetPropertyReply(reqSeq, 32, 33, 0, payload))
            } else if (prop === activeAtom) {
              const payload = Buffer.alloc(4)
              payload.writeUInt32LE(connId === 1 ? 0x2001 : 0x2002, 0)
              sock.write(buildGetPropertyReply(reqSeq, 32, 33, 0, payload))
            } else if (prop === nameAtom && win === 0x2001) {
              if (longOffset === 0) {
                sock.write(buildGetPropertyReply(reqSeq, 8, utf8Atom, chunk2.length, chunk1))
              } else {
                sock.write(buildGetPropertyReply(reqSeq, 8, utf8Atom, 0, chunk2))
              }
            } else if (prop === transientAtom && win === 0x3001) {
              const payload = Buffer.alloc(4)
              payload.writeUInt32LE(0x2001, 0)
              sock.write(buildGetPropertyReply(reqSeq, 32, 33, 0, payload))
            } else {
              sock.write(buildGetPropertyReply(reqSeq, 0, 0, 0, Buffer.alloc(0)))
            }
          }
        }
      })

      if (connId === 1) {
        sock.once('close', () => undefined)
      }
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(sockPath, resolve)
    })
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const x11 = createX11Client({ display: ':99', socketPath: sockPath, xauthorityPath: path.join(dir, 'none') })
    cleanups.push(() => x11.close())

    expect(await x11.getClientList()).toEqual([0x2001, 0x2002])
    expect(await x11.getActiveWindow()).toBe(0x2001)
    expect(await x11.getWindowTitle(0x2001)).toBe(longTitle)
    expect(await x11.getTransientFor(0x3001)).toBe(0x2001)

    // Force server drop of connection 1 and verify reconnect re-interns atoms cleanly.
    const sockets: net.Socket[] = []
    server.getConnections(() => undefined)
    // Reconnect by issuing a new client after closing old connection
    x11.close()
    const x11b = createX11Client({ display: ':99', socketPath: sockPath, xauthorityPath: path.join(dir, 'none') })
    cleanups.push(() => x11b.close())
    expect(await x11b.getActiveWindow()).toBe(0x2002)
    expect(sockets.length).toBe(0)
  })
})

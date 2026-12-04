import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, createServer as createTcpServer, Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { openDatabase } from '../src/db/database.ts'
import { createVncProxy } from '../src/http/vnc-proxy.ts'
import { attachWebSocket } from '../src/http/websocket.ts'
import { workbenchRoute } from '../src/http/workbench.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createDesktopLease, desktopTarget } from '../src/services/desktop-lease.ts'
import type { Gateway } from '../src/services/gateway.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function rawWsUpgrade(port: number, path: string) {
  const socket = createConnection({ host: '127.0.0.1', port })
  cleanups.push(() => { socket.destroy() })
  await once(socket, 'connect')
  const key = randomBytes(16).toString('base64')
  socket.write(
    `GET ${path} HTTP/1.1\r\n`
    + `Host: 127.0.0.1:${port}\r\n`
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Key: ${key}\r\n`
    + 'Sec-WebSocket-Version: 13\r\n\r\n',
  )
  let handshake = ''
  while (!handshake.includes('\r\n\r\n')) {
    const [chunk] = await once(socket, 'data') as [Buffer]
    handshake += chunk.toString('utf8')
  }
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  expect(handshake).toContain('101 Switching Protocols')
  expect(handshake).toContain(accept)
  return socket
}

function sendMaskedControlFrame(socket: Socket, opcode: number) {
  const mask = randomBytes(4)
  socket.write(Buffer.from([0x80 | opcode, 0x80, mask[0]!, mask[1]!, mask[2]!, mask[3]!]))
}

it('serves ?preview=1 attachments inline with private caching without counting report downloads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-wb-http-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const db = openDatabase(':memory:')
  cleanups.push(() => db.close())
  const attachments = createAttachmentStore(db, dir)
  const stored = await attachments.upload('photo.png', Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'), 'image/png')
  const report = await attachments.upload('summary.md', Buffer.from('# report'), 'text/markdown')
  db.prepare("UPDATE attachments SET origin = 'report' WHERE id = ?").run(report.id)
  const reportDownloaded = vi.fn()
  const gateway = { workbench: { attachments, reportDownloaded } } as unknown as Gateway

  async function requestAttachment(urlPath: string) {
    let status = 0
    let headers: Record<string, string | number | readonly string[]> = {}
    let body: Buffer = Buffer.alloc(0)
    const response = {
      writeHead(code: number, hdrs: Record<string, string | number | readonly string[]>) {
        status = code
        headers = hdrs
        return this
      },
      end(chunk?: Buffer) {
        if (chunk) body = chunk
      },
    } as unknown as ServerResponse
    await workbenchRoute({ method: 'GET', headers: {} } as IncomingMessage, response, new URL('http://localhost' + urlPath), gateway)
    return { status, headers, body }
  }

  const previewRes = await requestAttachment(`/api/attachments/${report.id}?preview=1`)
  expect(previewRes.status).toBe(200)
  expect(previewRes.headers['content-disposition']).toMatch(/^inline; filename\*=UTF-8''summary\.md$/u)
  expect(previewRes.headers['cache-control']).toBe('private, max-age=3600')
  expect(previewRes.headers['x-content-type-options']).toBe('nosniff')
  expect(reportDownloaded).not.toHaveBeenCalled()

  const downloadRes = await requestAttachment(`/api/attachments/${report.id}`)
  expect(downloadRes.status).toBe(200)
  expect(downloadRes.headers['content-disposition']).toMatch(/^attachment; filename\*=UTF-8''summary\.md$/u)
  expect(downloadRes.headers['cache-control']).toBe('no-store')
  expect(reportDownloaded).toHaveBeenCalledWith(report.id)

  const uploadPreview = await requestAttachment(`/api/attachments/${stored.id}?preview=1`)
  expect(uploadPreview.headers['content-disposition']).toMatch(/^inline;/u)
  expect(uploadPreview.headers['cache-control']).toBe('private, max-age=3600')
})

it('uses a 25s WebSocket heartbeat with 2-miss tolerance before terminating', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const pingSpy = vi.spyOn(WebSocket.prototype, 'ping')
  const terminateSpy = vi.spyOn(WebSocket.prototype, 'terminate')

  const subscribed = Promise.withResolvers<void>()
  const pongSeen = Promise.withResolvers<void>()
  const origEmit = WebSocket.prototype.emit
  vi.spyOn(WebSocket.prototype, 'emit').mockImplementation(function (this: WebSocket, event: string | symbol, ...args: unknown[]) {
    if (event === 'pong') pongSeen.resolve()
    return origEmit.call(this, event, ...args)
  })
  const server = createServer()
  const gateway = {
    desktop: undefined,
    auth: {
      consumePrincipalTicket: (ticket: string) => ticket === 'ok' ? { id: 'p1' } : undefined,
      track: () => () => {},
      active: () => true,
    },
    subscribe: () => {
      subscribed.resolve()
      return { update() {}, close() {} }
    },
  } as unknown as Gateway
  const closeWs = attachWebSocket(server, gateway)
  cleanups.push(closeWs)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('port expected')

  const client = await rawWsUpgrade(addr.port, '/ws?ticket=ok&appState=active&protocol=2')
  await subscribed.promise

  // Tick 1 at 25s: sends first ping (1 missed if unanswered).
  vi.advanceTimersByTime(25_000)
  expect(pingSpy).toHaveBeenCalledTimes(1)
  expect(terminateSpy).not.toHaveBeenCalled()

  // Tick 2 at 50s: tolerates 1st miss and sends second ping.
  vi.advanceTimersByTime(25_000)
  expect(pingSpy).toHaveBeenCalledTimes(2)
  expect(terminateSpy).not.toHaveBeenCalled()

  // Send a pong back -> resets missed count to 0.
  sendMaskedControlFrame(client, 0x0A)
  await pongSeen.promise

  // Two more unanswered ticks (25s + 25s) still tolerated; 3rd tick terminates.
  vi.advanceTimersByTime(25_000)
  expect(terminateSpy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(25_000)
  expect(terminateSpy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(25_000)
  expect(terminateSpy).toHaveBeenCalledTimes(1)
})

it('configures TCP noDelay, high-water-mark backpressure, and 25s 2-miss heartbeat on VNC proxy', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const setNoDelaySpy = vi.spyOn(Socket.prototype, 'setNoDelay')
  const pingSpy = vi.spyOn(WebSocket.prototype, 'ping')
  const terminateSpy = vi.spyOn(WebSocket.prototype, 'terminate')

  const backend = createTcpServer()
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  cleanups.push(() => new Promise<void>((resolve) => backend.close(() => resolve())))
  const backendAddr = backend.address()
  if (!backendAddr || typeof backendAddr === 'string') throw new Error('backend port expected')

  const lease = createDesktopLease(desktopTarget(`127.0.0.1:${backendAddr.port}`))
  const issued = lease.issue('p1', 'takeover')!
  const vnc = createVncProxy(lease, {
    active: () => true,
    track: () => () => {},
  } as unknown as Parameters<typeof createVncProxy>[1])
  cleanups.push(() => vnc.close())

  const server = createServer()
  server.on('upgrade', (req, sock, head) => vnc.upgrade(req, sock, head))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('server port expected')

  const connected = once(backend, 'connection')
  const client = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/vnc?ticket=${issued.ticket}`, { autoPong: false })
  cleanups.push(() => { client.terminate() })
  const [[peer]] = await Promise.all([connected as Promise<[Socket]>, once(client, 'open')])
  cleanups.push(() => { peer.destroy() })

  async function serverMessage(frame: Buffer) {
    const received = once(client, 'message')
    peer.write(frame)
    const [data, binary] = await received
    expect(binary).toBe(true)
    expect(data).toEqual(frame)
  }

  async function clientMessage(frame: Buffer) {
    client.send(frame)
    let data: Buffer | null
    while ((data = peer.read(frame.length)) === null) await once(peer, 'readable')
    expect(data).toEqual(frame)
  }

  const version = Buffer.from('RFB 003.008\n')
  await serverMessage(version)
  await clientMessage(version)
  await serverMessage(Buffer.from([1, 1]))
  await clientMessage(Buffer.from([1]))
  await serverMessage(Buffer.alloc(4))
  await clientMessage(Buffer.from([1]))
  // 1×1 framebuffer, little-endian 32 bpp RGB888, empty desktop name.
  await serverMessage(Buffer.from([
    0, 1, 0, 1, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0, 0, 0, 0, 0,
  ]))

  const tcp = setNoDelaySpy.mock.contexts.find((socket, i): socket is Socket =>
    socket instanceof Socket && socket.remotePort === backendAddr.port && setNoDelaySpy.mock.calls[i]?.[0] === true,
  )
  if (!tcp) throw new Error('expected setNoDelay(true) on the proxy TCP connection')
  const pause = vi.spyOn(tcp, 'pause')
  const resume = vi.spyOn(tcp, 'resume')

  function serverCutText(text: Buffer) {
    const header = Buffer.alloc(8)
    header[0] = 3
    header.writeUInt32BE(text.length, 4)
    return Buffer.concat([header, text])
  }

  await serverMessage(serverCutText(Buffer.from('small')))
  expect(pause).not.toHaveBeenCalled()
  expect(resume).not.toHaveBeenCalled()

  // The proxy samples once after queuing the frame and again in the send callback.
  vi.spyOn(WebSocket.prototype, 'bufferedAmount', 'get')
    .mockReturnValueOnce(600 * 1024)
    .mockReturnValue(64 * 1024)
  await serverMessage(serverCutText(Buffer.alloc(1024 - 8, 0x41)))
  expect(pause).toHaveBeenCalledTimes(1)
  expect(resume).toHaveBeenCalledTimes(1)
  expect(pause).toHaveBeenCalledBefore(resume)
  expect(tcp.isPaused()).toBe(false)

  vi.advanceTimersByTime(24_999)
  expect(pingSpy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(pingSpy).toHaveBeenCalledTimes(1)
  expect(terminateSpy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(25_000)
  expect(pingSpy).toHaveBeenCalledTimes(2)
  expect(terminateSpy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(25_000)
  expect(terminateSpy).toHaveBeenCalledTimes(1)
})

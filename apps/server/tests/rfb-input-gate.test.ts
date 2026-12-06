import { afterEach, expect, it, vi } from 'vitest'
import { createRfbInputGate } from '../src/http/rfb-input-gate.ts'

afterEach(() => vi.useRealTimers())

function connection(mode: 'view' | 'takeover' = 'takeover') {
  const server: Buffer[] = []
  const client: Buffer[] = []
  const gate = createRfbInputGate({ mode, initialOpen: true, forwardToClient: b => client.push(b), forwardToServer: b => server.push(b) })
  const version = Buffer.from('RFB 003.008\n')
  const init = Buffer.alloc(24)
  init[4] = 32
  expect(gate.receiveServer(version)).toBe(true)
  expect(gate.receiveClient(version)).toBe(true)
  expect(gate.receiveServer(Buffer.from([1, 1]))).toBe(true)
  expect(gate.receiveClient(Buffer.from([1]))).toBe(true)
  expect(gate.receiveServer(Buffer.alloc(4))).toBe(true)
  expect(gate.receiveClient(Buffer.from([1]))).toBe(true)
  expect(gate.receiveServer(init)).toBe(true)
  server.length = client.length = 0
  return { ...gate, server, client }
}

function encodings(values: number[]) {
  const frame = Buffer.alloc(4 + values.length * 4)
  frame[0] = 2
  frame.writeUInt16BE(values.length, 2)
  values.forEach((value, index) => frame.writeInt32BE(value, 4 + index * 4))
  return frame
}

function rect(encoding: number, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(1, 6)
  header.writeInt32BE(encoding, 8)
  return Buffer.concat([header, payload])
}

function update(...rects: Buffer[]) {
  return Buffer.concat([Buffer.from([0, 0, 0, rects.length]), ...rects])
}

it('keeps view sockets read-only and removes Fence and extended clipboard negotiation', () => {
  const view = connection('view')
  view.controller.open()
  expect(view.controller.isOpen()).toBe(false)
  view.receiveClient(encodings([-312, 7, 0xc0a1e5ce | 0, 0]))
  expect(view.server).toEqual([encodings([7, 0])])
  for (const type of [4, 5, 6, 248, 250, 251, 255]) expect(connection('view').receiveClient(Buffer.from([type]))).toBe(false)
})

it('only negotiates frameable pixel encodings during takeover', () => {
  const rfb = connection()
  rfb.receiveClient(encodings([7, -260, 50, 16, 1, 6, 0, -312]))
  expect(rfb.server).toEqual([encodings([16, 1, 6, 0, -312])])
})

const key = Buffer.from([4, 1, 0, 0, 0, 0, 255, 225])
const qemu = Buffer.from([255, 0, 0, 1, 0, 0, 0, 65, 0, 0, 0, 30])
const pointer = Buffer.from([5, 1, 0, 40, 0, 80])
const extended = Buffer.from([5, 128, 0, 12, 0, 13, 1])

it('frames mixed standard and extended pointers and releases each held input once', () => {
  const rfb = connection()
  const frames = [key, qemu, pointer, extended, key]
  for (const byte of Buffer.concat(frames)) expect(rfb.receiveClient(Buffer.from([byte]))).toBe(true)
  expect(rfb.server).toEqual(frames)
  rfb.controller.close()
  rfb.controller.close()
  expect(rfb.server.slice(frames.length)).toEqual([
    Buffer.from([5, 0, 0, 12, 0, 13]),
    Buffer.from([255, 0, 0, 0, 0, 0, 0, 65, 0, 0, 0, 30]),
    Buffer.from([4, 0, 0, 0, 0, 0, 255, 225]),
  ])
})

it.each([-3, 3, -262145, 262145, -2147483648])('bounds signed clipboard length %i before forwarding', len => {
  const rfb = connection()
  const frame = Buffer.alloc(11)
  frame[0] = 6
  frame.writeInt32BE(len, 4)
  const valid = Math.abs(len) === 3
  expect(rfb.receiveClient(frame)).toBe(valid)
  expect(rfb.server).toEqual(valid ? [frame] : [])
})

it('intercepts only proxy replies at message boundaries across split framebuffer updates', async () => {
  const rfb = connection()
  rfb.receiveServer(update(rect(-312)))
  const drained = rfb.controller.drainServerFence()
  const request = rfb.server.at(-1)!
  const ack = Buffer.from(request)
  ack.writeUInt32BE(1, 4)
  const len = Buffer.alloc(4)
  len.writeUInt32BE(ack.length)
  const pixels = update(rect(16, Buffer.concat([len, ack])), rect(1, Buffer.alloc(4)), rect(0, Buffer.alloc(4)),
    rect(-261, Buffer.from([2])), rect(6, Buffer.concat([len, ack])))
  rfb.client.length = 0
  for (const byte of Buffer.concat([pixels, request, ack, Buffer.from([2])])) {
    expect(rfb.receiveServer(Buffer.from([byte]))).toBe(true)
  }
  expect(await drained).toBe('ok')
  expect(rfb.client).toEqual([pixels, request, Buffer.from([2])])
})

it('distinguishes an unsupported Fence, a missing acknowledgement and lost framing', async () => {
  vi.useFakeTimers()
  const rfb = connection()
  expect(await rfb.controller.drainServerFence()).toBe('unsupported')
  rfb.receiveServer(update(rect(-312)))
  const first = rfb.controller.drainServerFence()
  const ack = Buffer.from(rfb.server.at(-1)!)
  ack.writeUInt32BE(0, 4)
  rfb.receiveServer(ack)
  expect(await first).toBe('failed')
  const late = rfb.controller.drainServerFence(200)
  const lateAck = Buffer.from(rfb.server.at(-1)!)
  lateAck.writeUInt32BE(1, 4)
  vi.advanceTimersByTime(201)
  expect(await late).toBe('failed')
  rfb.client.length = 0
  rfb.receiveServer(lateAck)
  expect(rfb.client).toEqual([])
  const lost = rfb.controller.drainServerFence()
  expect(rfb.receiveServer(update(rect(7)))).toBe(false)
  expect(await lost).toBe('failed')
  expect(await rfb.controller.drainServerFence()).toBe('failed')
})

it('discards queued input and a pointer spanning the FIFO marker even after reopen', async () => {
  const rfb = connection()
  rfb.controller.close()
  const marker = rfb.controller.awaitCutoverMarker(1)
  rfb.receiveClient(Buffer.concat([key, pointer.subarray(0, 3)]))
  rfb.controller.observeCutoverMarker(1)
  expect(await marker).toBe(true)
  rfb.controller.open(1)
  rfb.receiveClient(Buffer.concat([pointer.subarray(3), qemu]))
  expect(rfb.server).toEqual([qemu])
  expect(await rfb.controller.awaitCutoverMarker(1)).toBe(false)
})

it('keeps the gate closed on a missing marker and rejects waiters on disconnect', async () => {
  vi.useFakeTimers()
  const rfb = connection()
  rfb.controller.close()
  const marker = rfb.controller.awaitCutoverMarker(1, 100)
  vi.advanceTimersByTime(101)
  expect(await marker).toBe(false)
  const next = rfb.controller.awaitCutoverMarker(2)
  rfb.destroy()
  expect(await next).toBe(false)
  rfb.controller.open()
  expect(rfb.controller.isOpen()).toBe(false)
})

it('preserves boundaries for pseudo-rectangles, signed server text, color maps, XVP and LastRect', () => {
  const rfb = connection()
  const framebuffer = update(
    rect(-223), rect(-258), rect(-261, Buffer.from([7])), rect(-309), rect(-313), rect(-316),
    rect(-239, Buffer.alloc(5)), rect(0x574d5664, Buffer.alloc(10)), rect(0x574d5664, Buffer.from([1, 0, 1, 2, 3, 4])),
    rect(-308, Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.alloc(16)])), rect(-307, Buffer.from([0, 0, 0, 2, 7, 8])),
    rect(-224))
  framebuffer.writeUInt16BE(65535, 2)
  const messages = [framebuffer, Buffer.from([1, 0, 0, 0, 0, 1, 1, 2, 3, 4, 5, 6]), Buffer.from([2]),
    Buffer.from([3, 0, 0, 0, 255, 255, 255, 254, 1, 2]), Buffer.from([150]), Buffer.from([250, 0, 1, 1])]
  for (const byte of Buffer.concat(messages)) expect(rfb.receiveServer(Buffer.from([byte]))).toBe(true)
  expect(rfb.client).toEqual(messages)
  expect(rfb.receiveServer(Buffer.from([255, 0]))).toBe(false)
})

it('handles fragmented SetPixelFormat, framebuffer requests, continuous updates, XVP and screen layout', () => {
  const rfb = connection()
  const format = Buffer.alloc(20)
  format[4] = 16
  const layout = Buffer.alloc(40)
  layout[0] = 251
  layout[6] = 2
  const frames = [format, Buffer.from([3, 0, 0, 0, 0, 0, 0, 2, 0, 2]), Buffer.from([150, 1, 0, 0, 0, 0, 0, 2, 0, 2]),
    Buffer.from([250, 0, 1, 4]), layout]
  for (const byte of Buffer.concat(frames)) expect(rfb.receiveClient(Buffer.from([byte]))).toBe(true)
  expect(rfb.server).toEqual(frames)
  const data = update(rect(0, Buffer.alloc(2)))
  expect(rfb.receiveServer(data)).toBe(true)
  expect(rfb.client).toEqual([data])
})

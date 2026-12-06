import crypto from 'node:crypto'
import type { DesktopMode } from '@hachimi/protocol'

const rfbVersion = Buffer.from('RFB 003.008\n')
const maxClientCutTextBytes = 256 * 1024
const maxServerCutTextBytes = 4 * 1024 * 1024
const maxSetEncodingsBytes = 4096

// RFB encodings & pseudo-encodings
const encRaw = 0
const encCopyRect = 1
const encZlib = 6
const encZrle = 16
const pseudoDesktopSize = -223
const pseudoLastRect = -224
const pseudoCursor = -239
const pseudoQemuExtendedKey = -258
const pseudoQemuLed = -261
const pseudoDesktopName = -307
const pseudoExtendedDesktopSize = -308
const pseudoXvp = -309
const pseudoFence = -312
const pseudoContinuousUpdates = -313
const pseudoExtendedMouseButtons = -316
const pseudoExtendedClipboard = 0xc0a1e5ce | 0
const pseudoVmwareCursor = 0x574d5664

const viewDisabledEncodings = new Set([pseudoFence, pseudoExtendedClipboard])

// Takeover mode filters pixel encodings to the exact deterministic set
// whose Server->Client rectangle lengths are 100% spec-framed without decompression,
// enabling rock-solid interception of proxy-originated ServerFence(248) replies.
const takeoverAllowedEncodings = new Set([
  encRaw,
  encCopyRect,
  encZlib,
  encZrle,
  pseudoDesktopSize,
  pseudoLastRect,
  pseudoCursor,
  pseudoQemuExtendedKey,
  pseudoQemuLed,
  pseudoDesktopName,
  pseudoExtendedDesktopSize,
  pseudoXvp,
  pseudoFence,
  pseudoContinuousUpdates,
  pseudoExtendedMouseButtons,
  pseudoExtendedClipboard,
  pseudoVmwareCursor,
])

function isQualityOrCompressPseudo(enc: number): boolean {
  return (enc >= -32 && enc <= -23) || (enc >= -256 && enc <= -247)
}

function rewriteSetEncodings(frame: Buffer, mode: DesktopMode): Buffer {
  const out = Buffer.alloc(frame.length + 4)
  let length = 4
  let hasFence = false
  for (let offset = 4; offset < frame.length; offset += 4) {
    const enc = frame.readInt32BE(offset)
    if (mode === 'view') {
      if (viewDisabledEncodings.has(enc)) continue
    } else {
      if (!takeoverAllowedEncodings.has(enc) && !isQualityOrCompressPseudo(enc)) continue
      if (enc === pseudoFence) hasFence = true
    }
    out.writeInt32BE(enc, length)
    length += 4
  }
  if (mode === 'takeover' && !hasFence) {
    out.writeInt32BE(pseudoFence, length)
    length += 4
  }
  out[0] = 2
  out.writeUInt16BE((length - 4) / 4, 2)
  return out.subarray(0, length)
}

function buildKeyEvent(down: boolean, keysym: number): Buffer {
  const buf = Buffer.alloc(8)
  buf[0] = 4
  buf[1] = down ? 1 : 0
  buf.writeUInt32BE(keysym >>> 0, 4)
  return buf
}

function buildQemuKeyEvent(down: boolean, keysym: number, keycode: number): Buffer {
  const buf = Buffer.alloc(12)
  buf[0] = 255
  buf[1] = 0
  buf.writeUInt16BE(down ? 1 : 0, 2)
  buf.writeUInt32BE(keysym >>> 0, 4)
  buf.writeUInt32BE(keycode >>> 0, 8)
  return buf
}

function buildPointerEvent(mask: number, x: number, y: number): Buffer {
  const buf = Buffer.alloc(6)
  buf[0] = 5
  buf[1] = mask & 0x7f
  buf.writeUInt16BE(x & 0xffff, 2)
  buf.writeUInt16BE(y & 0xffff, 4)
  return buf
}

function buildClientFence(flags: number, payload: Buffer): Buffer {
  const buf = Buffer.alloc(9 + payload.length)
  buf[0] = 248
  buf.writeUInt32BE(flags >>> 0, 4)
  buf[8] = payload.length
  payload.copy(buf, 9)
  return buf
}

export interface RfbGateController {
  isOpen(): boolean
  open(cutoverSeq?: number): void
  close(): void
  releaseHeldInputs(): void
  latestCutover(): number
  observeCutoverMarker(cutoverSeq: number): void
  awaitCutoverMarker(cutoverSeq: number, timeoutMs?: number): Promise<boolean>
  drainServerFence(timeoutMs?: number): Promise<'ok' | 'unsupported' | 'failed'>
}

export function createRfbInputGate(options: {
  mode: DesktopMode
  initialOpen?: boolean
  onCutoverTimeout?: () => void
  forwardToServer: (chunk: Buffer) => void
  forwardToClient: (chunk: Buffer) => void
}) {
  const mode = options.mode
  let gateOpen = mode === 'takeover' ? Boolean(options.initialOpen) : false
  let phase:
    | 'serverVersion'
    | 'clientVersion'
    | 'serverSecurity'
    | 'clientSecurity'
    | 'serverResult'
    | 'clientInit'
    | 'serverInit'
    | 'frames' = 'serverVersion'

  let clientBuf: Buffer = Buffer.alloc(0)
  let serverBuf: Buffer = Buffer.alloc(0)
  let bytesPerPixel = 4
  let serverFramingLost = false
  let serverSupportsFence = false

  // Track forwarded held inputs so closing gate / cutting over cleanly releases them.
  const heldKeysyms = new Set<number>()
  const heldQemuKeys = new Map<number, number>() // keycode -> keysym
  let heldPointerMask = 0
  let lastPointerX = 0
  let lastPointerY = 0

  // Client WebSocket FIFO cutover markers
  let destroyed = false
  let discardPartial = false
  let lastRequestedMarker = 0
  let cutoverTimer: ReturnType<typeof setTimeout> | undefined
  let highestCutoverSeq = 0
  const cutoverWaiters = new Map<number, Set<() => void>>()

  // Proxy-originated RFB Fence barrier state
  let activeFence: {
    payload: Buffer
    resolve: (result: 'ok' | 'failed') => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  function emitToServer(buf: Buffer) {
    if (buf.length > 0) options.forwardToServer(buf)
  }

  function emitToClient(buf: Buffer) {
    if (buf.length > 0) options.forwardToClient(buf)
  }

  function releaseHeldInputs() {
    if (mode !== 'takeover' || phase !== 'frames') return
    if (heldPointerMask !== 0) {
      heldPointerMask = 0
      emitToServer(buildPointerEvent(0, lastPointerX, lastPointerY))
    }
    for (const [keycode, keysym] of heldQemuKeys.entries()) {
      emitToServer(buildQemuKeyEvent(false, keysym, keycode))
    }
    heldQemuKeys.clear()
    for (const keysym of heldKeysyms) {
      emitToServer(buildKeyEvent(false, keysym))
    }
    heldKeysyms.clear()
  }

  function open(cutoverSeq?: number) {
    if ((cutoverSeq ?? 0) !== highestCutoverSeq) return
    clearTimeout(cutoverTimer)
    if (mode !== 'takeover' || destroyed || serverFramingLost) return
    if (clientBuf.length) discardPartial = true
    gateOpen = true
  }

  function close() {
    gateOpen = false
    if (clientBuf.length) discardPartial = true
    releaseHeldInputs()
  }

  function observeCutoverMarker(cutoverSeq: number) {
    if (!Number.isSafeInteger(cutoverSeq) || cutoverSeq <= 0) return
    if (cutoverSeq <= highestCutoverSeq || destroyed) return
    close()
    highestCutoverSeq = cutoverSeq
    clearTimeout(cutoverTimer)
    if (options.onCutoverTimeout) cutoverTimer = setTimeout(options.onCutoverTimeout, 25_000).unref()
    for (const [targetSeq, waiters] of cutoverWaiters.entries()) {
      if (highestCutoverSeq >= targetSeq) {
        cutoverWaiters.delete(targetSeq)
        for (const wake of waiters) wake()
      }
    }
  }

  function awaitCutoverMarker(cutoverSeq: number, timeoutMs = 5_000): Promise<boolean> {
    if (destroyed || !Number.isSafeInteger(cutoverSeq) || cutoverSeq <= lastRequestedMarker) return Promise.resolve(false)
    lastRequestedMarker = cutoverSeq
    if (highestCutoverSeq >= cutoverSeq) return Promise.resolve(highestCutoverSeq === cutoverSeq)
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        resolve(!destroyed && highestCutoverSeq === cutoverSeq)
      }
      const timer = setTimeout(() => {
        const set = cutoverWaiters.get(cutoverSeq)
        if (set) {
          set.delete(wake)
          if (set.size === 0) cutoverWaiters.delete(cutoverSeq)
        }
        resolve(false)
      }, timeoutMs)
      let set = cutoverWaiters.get(cutoverSeq)
      if (!set) {
        set = new Set()
        cutoverWaiters.set(cutoverSeq, set)
      }
      set.add(wake)
    })
  }

  function drainServerFence(timeoutMs = 3_000): Promise<'ok' | 'unsupported' | 'failed'> {
    if (mode !== 'takeover' || destroyed || phase !== 'frames' || serverFramingLost || activeFence) return Promise.resolve('failed')
    if (!serverSupportsFence) return Promise.resolve(serverBuf.length ? 'failed' : 'unsupported')
    const payload = crypto.randomBytes(8)
    // Flags: bit 31 = Request (0x80000000), bit 0 = BlockBefore (0x00000001)
    const flags = (0x80000000 | 0x00000001) >>> 0
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // Keep the payload until its late reply arrives or this socket closes.
        resolve('failed')
      }, timeoutMs)
      activeFence = { payload, resolve, timer }
      emitToServer(buildClientFence(flags, payload))
    })
  }

  function parseFramebufferUpdateLength(buf: Buffer): number | 'need_more' | 'unknown' {
    if (buf.length < 4) return 'need_more'
    const numRects = buf.readUInt16BE(2)
    let offset = 4
    for (let i = 0; i < numRects; i += 1) {
      if (offset + 12 > buf.length) return 'need_more'
      const width = buf.readUInt16BE(offset + 4)
      const height = buf.readUInt16BE(offset + 6)
      const enc = buf.readInt32BE(offset + 8)
      offset += 12

      if (enc === pseudoLastRect) {
        break
      }
      if (enc === pseudoFence) {
        serverSupportsFence = true
        continue
      }
      if (
        enc === pseudoDesktopSize
        || enc === pseudoQemuExtendedKey
        || enc === pseudoContinuousUpdates
        || enc === pseudoExtendedMouseButtons
        || enc === pseudoXvp
      ) {
        continue
      }
      if (enc === pseudoQemuLed) {
        if (offset >= buf.length) return 'need_more'
        offset += 1
        continue
      }
      if (enc === encCopyRect) {
        if (offset + 4 > buf.length) return 'need_more'
        offset += 4
        continue
      }
      if (enc === encRaw) {
        const rawBytes = width * height * bytesPerPixel
        if (offset + rawBytes > buf.length) return 'need_more'
        offset += rawBytes
        continue
      }
      if (enc === encZlib || enc === encZrle) {
        if (offset + 4 > buf.length) return 'need_more'
        const payloadLen = buf.readUInt32BE(offset)
        if (offset + 4 + payloadLen > buf.length) return 'need_more'
        offset += 4 + payloadLen
        continue
      }
      if (enc === pseudoDesktopName) {
        if (offset + 4 > buf.length) return 'need_more'
        const nameLen = buf.readUInt32BE(offset)
        if (offset + 4 + nameLen > buf.length) return 'need_more'
        offset += 4 + nameLen
        continue
      }
      if (enc === pseudoExtendedDesktopSize) {
        if (offset + 4 > buf.length) return 'need_more'
        const numScreens = buf[offset]!
        const total = 4 + numScreens * 16
        if (offset + total > buf.length) return 'need_more'
        offset += total
        continue
      }
      if (enc === pseudoCursor) {
        const pixels = width * height * bytesPerPixel
        const mask = Math.floor((width + 7) / 8) * height
        if (offset + pixels + mask > buf.length) return 'need_more'
        offset += pixels + mask
        continue
      }
      if (enc === pseudoVmwareCursor) {
        if (offset + 2 > buf.length) return 'need_more'
        const cursorType = buf[offset]!
        if (cursorType > 1) return 'unknown'
        const body = width * height * (cursorType === 0 ? 8 : 4)
        if (offset + 2 + body > buf.length) return 'need_more'
        offset += 2 + body
        continue
      }
      return 'unknown'
    }
    return offset
  }

  function receiveServer(chunk: Buffer): boolean {
    if (mode === 'view' && phase === 'frames') {
      emitToClient(chunk)
      return true
    }

    if (destroyed || serverFramingLost || serverBuf.length + chunk.length > 128 * 1024 * 1024) return false

    serverBuf = serverBuf.length === 0 ? chunk : Buffer.concat([serverBuf, chunk])

    // Handshake parsing
    while (phase !== 'frames') {
      if (phase === 'serverVersion') {
        if (serverBuf.length < rfbVersion.length) return true
        const frame = serverBuf.subarray(0, rfbVersion.length)
        if (!frame.equals(rfbVersion)) return false
        serverBuf = serverBuf.subarray(rfbVersion.length)
        phase = 'clientVersion'
        emitToClient(frame)
        return serverBuf.length === 0
      }
      if (phase === 'serverSecurity') {
        const count = serverBuf[0] ?? 0
        if (!count) return false
        if (serverBuf.length < count + 1) return true
        const frame = serverBuf.subarray(0, count + 1)
        if (!frame.subarray(1).includes(1)) return false
        serverBuf = serverBuf.subarray(count + 1)
        phase = 'clientSecurity'
        emitToClient(frame)
        return serverBuf.length === 0
      }
      if (phase === 'serverResult') {
        if (serverBuf.length < 4) return true
        const frame = serverBuf.subarray(0, 4)
        if (frame.readUInt32BE(0) !== 0) return false
        serverBuf = serverBuf.subarray(4)
        phase = 'clientInit'
        emitToClient(frame)
        return serverBuf.length === 0
      }
      if (phase === 'serverInit') {
        if (serverBuf.length < 24) return true
        const nameLen = serverBuf.readUInt32BE(20)
        if (nameLen > 1024 * 1024) return false
        const total = 24 + nameLen
        if (serverBuf.length < total) return true
        const bpp = serverBuf[4] ?? 32
        if (bpp === 8 || bpp === 16 || bpp === 32) bytesPerPixel = bpp / 8
        const frame = serverBuf.subarray(0, total)
        serverBuf = serverBuf.subarray(total)
        phase = 'frames'
        emitToClient(frame)
        break
      }
      // Server sent unexpected bytes during client-turn handshake phase.
      return false
    }

    if (mode === 'view') {
      if (serverBuf.length > 0) {
        emitToClient(serverBuf)
        serverBuf = Buffer.alloc(0)
      }
      return true
    }

    // Full Server->Client framing in takeover mode to safely intercept proxy Fence replies!
    while (serverBuf.length > 0) {
      const msgType = serverBuf[0]!
      if (msgType === 0) {
        const len = parseFramebufferUpdateLength(serverBuf)
        if (len === 'need_more') break
        if (len === 'unknown') return false
        emitToClient(serverBuf.subarray(0, len))
        serverBuf = serverBuf.subarray(len)
      } else if (msgType === 1) {
        if (serverBuf.length < 6) break
        const nColors = serverBuf.readUInt16BE(4)
        const total = 6 + nColors * 6
        if (serverBuf.length < total) break
        emitToClient(serverBuf.subarray(0, total))
        serverBuf = serverBuf.subarray(total)
      } else if (msgType === 2 || msgType === 150) {
        emitToClient(serverBuf.subarray(0, 1))
        serverBuf = serverBuf.subarray(1)
      } else if (msgType === 3) {
        if (serverBuf.length < 8) break
        const signedLen = serverBuf.readInt32BE(4)
        const bodyLen = Math.abs(signedLen)
        if (bodyLen > maxServerCutTextBytes) return false
        const total = 8 + bodyLen
        if (serverBuf.length < total) break
        emitToClient(serverBuf.subarray(0, total))
        serverBuf = serverBuf.subarray(total)
      } else if (msgType === 248) {
        if (serverBuf.length < 9) break
        const flags = serverBuf.readUInt32BE(4)
        const payloadLen = serverBuf[8]!
        if (payloadLen > 64) return false
        const total = 9 + payloadLen
        if (serverBuf.length < total) break
        const frame = serverBuf.subarray(0, total)
        const payload = frame.subarray(9, total)
        serverBuf = serverBuf.subarray(total)
        serverSupportsFence = true

        const isRequest = (flags & 0x80000000) !== 0
        if (!isRequest && activeFence && activeFence.payload.equals(payload)) {
          // Intercept proxy-originated Fence response cleanly — never leak to noVNC 1.7!
          const pending = activeFence
          activeFence = null
          clearTimeout(pending.timer)
          const blockBeforeAck = (flags & 0x00000001) !== 0
          pending.resolve(blockBeforeAck ? 'ok' : 'failed')
        } else {
          emitToClient(frame)
        }
      } else if (msgType === 250) {
        if (serverBuf.length < 4) break
        emitToClient(serverBuf.subarray(0, 4))
        serverBuf = serverBuf.subarray(4)
      } else {
        // QEMU submessage 0 is client-only. Unknown server messages have no reliable length.
        return false
      }
    }
    return true
  }

  function loseServerFraming(): false {
    serverFramingLost = true
    destroy()
    return false
  }

  function receiveClient(chunk: Buffer): boolean {
    if (destroyed) return false
    clientBuf = clientBuf.length === 0 ? chunk : Buffer.concat([clientBuf, chunk])

    if (phase !== 'frames') {
      if (phase === 'clientVersion') {
        if (clientBuf.length < rfbVersion.length) return true
        const frame = clientBuf.subarray(0, rfbVersion.length)
        if (!frame.equals(rfbVersion)) return false
        clientBuf = clientBuf.subarray(rfbVersion.length)
        phase = 'serverSecurity'
        emitToServer(frame)
        return clientBuf.length === 0
      }
      if (phase === 'clientSecurity') {
        if (clientBuf.length < 1) return true
        if (clientBuf.length !== 1 || clientBuf[0] !== 1) return false
        const frame = clientBuf
        clientBuf = Buffer.alloc(0)
        phase = 'serverResult'
        emitToServer(frame)
        return true
      }
      if (phase === 'clientInit') {
        if (clientBuf.length < 1) return true
        if (clientBuf.length !== 1 || clientBuf[0] !== 1) return false
        const frame = clientBuf
        clientBuf = Buffer.alloc(0)
        phase = 'serverInit'
        emitToServer(frame)
        return true
      }
      return false
    }

    while (clientBuf.length > 0) {
      const msgType = clientBuf[0]!

      if (mode === 'view') {
        // Strict view-only allowlist (matches rfb-view.ts exactly).
        if (msgType !== 0 && msgType !== 2 && msgType !== 3 && msgType !== 150) return false
        if (msgType === 2 && clientBuf.length < 4) return true
        const length = msgType === 0 ? 20 : msgType === 2 ? 4 + 4 * clientBuf.readUInt16BE(2) : 10
        if (length > maxSetEncodingsBytes) return false
        if (clientBuf.length < length) return true
        const frame = clientBuf.subarray(0, length)
        clientBuf = clientBuf.subarray(length)
        emitToServer(msgType === 2 ? rewriteSetEncodings(frame, 'view') : frame)
        continue
      }

      // Takeover mode: full Client->Server framing with dynamic input gate.
      const forwardInput = gateOpen && !discardPartial
      if (msgType === 0) {
        if (clientBuf.length < 20) return true
        const frame = clientBuf.subarray(0, 20)
        const bpp = frame[4] ?? 32
        if (bpp === 8 || bpp === 16 || bpp === 32) bytesPerPixel = bpp / 8
        clientBuf = clientBuf.subarray(20)
        emitToServer(frame)
      } else if (msgType === 2) {
        if (clientBuf.length < 4) return true
        const length = 4 + 4 * clientBuf.readUInt16BE(2)
        if (length > maxSetEncodingsBytes) return false
        if (clientBuf.length < length) return true
        const frame = clientBuf.subarray(0, length)
        clientBuf = clientBuf.subarray(length)
        emitToServer(rewriteSetEncodings(frame, 'takeover'))
      } else if (msgType === 3 || msgType === 150) {
        if (clientBuf.length < 10) return true
        const frame = clientBuf.subarray(0, 10)
        clientBuf = clientBuf.subarray(10)
        emitToServer(frame)
      } else if (msgType === 4) {
        // KeyEvent (8 bytes)
        if (clientBuf.length < 8) return true
        const frame = clientBuf.subarray(0, 8)
        clientBuf = clientBuf.subarray(8)
        if (forwardInput) {
          const down = frame[1] !== 0
          const keysym = frame.readUInt32BE(4)
          if (down) heldKeysyms.add(keysym)
          else heldKeysyms.delete(keysym)
          emitToServer(frame)
        }
      } else if (msgType === 5) {
        // PointerEvent: per-frame bit 7 marker selects 7-byte extended vs 6-byte standard!
        if (clientBuf.length < 2) return true
        const isExtended = (clientBuf[1]! & 0x80) !== 0
        const length = isExtended ? 7 : 6
        if (clientBuf.length < length) return true
        const frame = clientBuf.subarray(0, length)
        clientBuf = clientBuf.subarray(length)
        if (forwardInput) {
          const lower = frame[1]! & 0x7f
          const higher = isExtended ? frame[6]! : 0
          heldPointerMask = lower | (higher << 7)
          lastPointerX = frame.readUInt16BE(2)
          lastPointerY = frame.readUInt16BE(4)
          emitToServer(frame)
        }
      } else if (msgType === 6) {
        // ClientCutText (signed int32 length for extended clipboard, bounded)
        if (clientBuf.length < 8) return true
        const signedLen = clientBuf.readInt32BE(4)
        const bodyLen = Math.abs(signedLen)
        if (bodyLen > maxClientCutTextBytes) return false
        const total = 8 + bodyLen
        if (clientBuf.length < total) return true
        const frame = clientBuf.subarray(0, total)
        clientBuf = clientBuf.subarray(total)
        if (forwardInput) emitToServer(frame)
      } else if (msgType === 248) {
        // ClientFence
        if (clientBuf.length < 9) return true
        const payloadLen = clientBuf[8]!
        if (payloadLen > 64) return false
        const total = 9 + payloadLen
        if (clientBuf.length < total) return true
        const frame = clientBuf.subarray(0, total)
        clientBuf = clientBuf.subarray(total)
        emitToServer(frame)
      } else if (msgType === 250) {
        if (clientBuf.length < 4) return true
        const frame = clientBuf.subarray(0, 4)
        clientBuf = clientBuf.subarray(4)
        if (forwardInput) emitToServer(frame)
      } else if (msgType === 251) {
        // SetDesktopSize
        if (clientBuf.length < 8) return true
        const numScreens = clientBuf[6]!
        const total = 8 + numScreens * 16
        if (clientBuf.length < total) return true
        const frame = clientBuf.subarray(0, total)
        clientBuf = clientBuf.subarray(total)
        if (forwardInput) emitToServer(frame)
      } else if (msgType === 255) {
        // QEMUClientMessage: subType 0 = QEMUExtendedKeyEvent (12 bytes)
        if (clientBuf.length < 2) return true
        const subType = clientBuf[1]!
        if (subType !== 0) return false
        if (clientBuf.length < 12) return true
        const frame = clientBuf.subarray(0, 12)
        clientBuf = clientBuf.subarray(12)
        if (forwardInput) {
          const down = frame.readUInt16BE(2) !== 0
          const keysym = frame.readUInt32BE(4)
          const keycode = frame.readUInt32BE(8)
          if (down) heldQemuKeys.set(keycode, keysym)
          else heldQemuKeys.delete(keycode)
          emitToServer(frame)
        }
      } else {
        return false
      }
      discardPartial = false
    }

    return true
  }

  function destroy() {
    clearTimeout(cutoverTimer)
    destroyed = true
    close()
    if (activeFence) {
      clearTimeout(activeFence.timer)
      activeFence.resolve('failed')
      activeFence = null
    }
    for (const waiters of cutoverWaiters.values()) {
      for (const wake of waiters) wake()
    }
    cutoverWaiters.clear()
  }

  return {
    receiveServer: (chunk: Buffer) => receiveServer(chunk) || loseServerFraming(),
    receiveClient,
    destroy,
    controller: {
      isOpen: () => gateOpen,
      open,
      close,
      releaseHeldInputs,
      latestCutover: () => highestCutoverSeq,
      observeCutoverMarker,
      awaitCutoverMarker,
      drainServerFence,
    } satisfies RfbGateController,
  }
}

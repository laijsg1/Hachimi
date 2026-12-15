import { describe, expect, it, vi } from 'vitest'
import { toRfbChannel } from '../src/framework/components/VncCanvas.tsx'

const requiredProps = [
  'send', 'close', 'binaryType', 'onerror', 'onmessage', 'onopen', 'onclose', 'protocol', 'readyState',
] as const

describe('toRfbChannel', () => {
  it('returns native-shaped WebSocket channels unchanged', () => {
    class NativeLikeWebSocket {
      binaryType: BinaryType = 'blob'
      onerror: WebSocket['onerror'] = null
      onmessage: WebSocket['onmessage'] = null
      onopen: WebSocket['onopen'] = null
      onclose: WebSocket['onclose'] = null
      protocol = 'binary'
      readyState = 1
      send() {}
      close() {}
    }

    const nativeSocket = new NativeLikeWebSocket() as unknown as WebSocket
    expect(toRfbChannel(nativeSocket)).toBe(nativeSocket)
  })

  it('adapts subclassed WebSocket channels whose methods live on a grandparent prototype', () => {
    const sent: Array<{ receiver: unknown; data: unknown }> = []
    const closed: Array<{ receiver: unknown; code?: number; reason?: string }> = []

    class BaseWebSocketMock {
      #binaryType: BinaryType = 'blob'
      #onerror: WebSocket['onerror'] = null
      #onmessage: WebSocket['onmessage'] = null
      #onopen: WebSocket['onopen'] = null
      #onclose: WebSocket['onclose'] = null
      #protocol = ''
      #readyState = 0

      get binaryType() { return this.#binaryType }
      set binaryType(value: BinaryType) { this.#binaryType = value }
      get onerror() { return this.#onerror }
      set onerror(value: WebSocket['onerror']) { this.#onerror = value }
      get onmessage() { return this.#onmessage }
      set onmessage(value: WebSocket['onmessage']) { this.#onmessage = value }
      get onopen() { return this.#onopen }
      set onopen(value: WebSocket['onopen']) { this.#onopen = value }
      get onclose() { return this.#onclose }
      set onclose(value: WebSocket['onclose']) { this.#onclose = value }
      get protocol() { return this.#protocol }
      get readyState() { return this.#readyState }

      setStateForTest(protocol: string, readyState: number) {
        this.#protocol = protocol
        this.#readyState = readyState
      }

      send(data: Parameters<WebSocket['send']>[0]) {
        sent.push({ receiver: this, data })
      }

      close(code?: number, reason?: string) {
        closed.push({ receiver: this, code, reason })
      }
    }

    // Subclass mimics Playwright's routeWebSocket WebSocketMock wrapper:
    // none of send/close/getters exist on own properties or the immediate prototype.
    class WrappedWebSocketSubclass extends BaseWebSocketMock {
      constructor() {
        super()
      }
    }

    const wrapped = new WrappedWebSocketSubclass()
    const ownAndFirstProto = new Set([
      ...Object.keys(wrapped),
      ...Object.getOwnPropertyNames(Object.getPrototypeOf(wrapped)),
    ])
    expect(ownAndFirstProto.has('send')).toBe(false)

    const adapted = toRfbChannel(wrapped as unknown as WebSocket)
    expect(adapted).not.toBe(wrapped)

    // noVNC 1.7 Websock.attach() checks Object.keys(channel) + immediate prototype own properties.
    const ownEnumerable = new Set(Object.keys(adapted))
    for (const prop of requiredProps) {
      expect(ownEnumerable.has(prop), `Expected own enumerable property ${prop}`).toBe(true)
    }

    // Live delegation for getters/setters and bound methods.
    adapted.binaryType = 'arraybuffer'
    expect(wrapped.binaryType).toBe('arraybuffer')
    expect(adapted.binaryType).toBe('arraybuffer')

    const onOpen = vi.fn()
    const onMessage = vi.fn()
    const onError = vi.fn()
    const onClose = vi.fn()
    adapted.onopen = onOpen
    adapted.onmessage = onMessage
    adapted.onerror = onError
    adapted.onclose = onClose
    expect(wrapped.onopen).toBe(onOpen)
    expect(wrapped.onmessage).toBe(onMessage)
    expect(wrapped.onerror).toBe(onError)
    expect(wrapped.onclose).toBe(onClose)
    expect(adapted.onopen).toBe(onOpen)
    expect(adapted.onmessage).toBe(onMessage)
    expect(adapted.onerror).toBe(onError)
    expect(adapted.onclose).toBe(onClose)

    wrapped.setStateForTest('binary', 1)
    expect(adapted.protocol).toBe('binary')
    expect(adapted.readyState).toBe(1)

    const payload = new Uint8Array([1, 2, 3])
    adapted.send(payload)
    adapted.close(1000, 'done')
    expect(sent).toEqual([{ receiver: wrapped, data: payload }])
    expect(closed).toEqual([{ receiver: wrapped, code: 1000, reason: 'done' }])
  })
})

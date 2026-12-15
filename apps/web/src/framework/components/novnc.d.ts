declare module '@novnc/novnc' {
  export interface RfbRawChannel {
    send(data: Parameters<WebSocket['send']>[0]): void
    close(code?: number, reason?: string): void
    binaryType: BinaryType
    onerror: WebSocket['onerror']
    onmessage: WebSocket['onmessage']
    onopen: WebSocket['onopen']
    onclose: WebSocket['onclose']
    readonly protocol: string
    readonly readyState: number
  }

  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, channel: WebSocket | RfbRawChannel, options?: { shared?: boolean })
    viewOnly: boolean
    scaleViewport: boolean
    qualityLevel: number
    compressionLevel: number
    sendKey(keysym: number, code?: string): void
    disconnect(): void
  }
}

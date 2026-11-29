declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, channel: WebSocket, options?: { shared?: boolean })
    viewOnly: boolean
    scaleViewport: boolean
    qualityLevel: number
    compressionLevel: number
    sendKey(keysym: number, code?: string): void
    disconnect(): void
  }
}

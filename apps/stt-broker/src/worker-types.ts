export type TimingSafeEqual = (a: Uint8Array, b: Uint8Array) => boolean

export type RateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export type RateLimiters = {
  registration?: RateLimiter
  api?: RateLimiter
  upstreamGlobal?: RateLimiter
}

export type WorkerWebSocketMessageEvent = {
  data: string | ArrayBuffer | ArrayBufferView | Blob
}

export type WorkerWebSocketCloseEvent = {
  code?: number
  reason?: string
}

export type WorkerWebSocket = {
  binaryType?: 'arraybuffer' | 'blob'
  accept(): void
  send(data: string | ArrayBuffer | ArrayBufferView): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'message', listener: (event: WorkerWebSocketMessageEvent) => void): void
  addEventListener(type: 'close', listener: (event: WorkerWebSocketCloseEvent) => void): void
  addEventListener(type: 'error', listener: (event: unknown) => void): void
}

export type WebSocketPairLike = {
  0: WorkerWebSocket
  1: WorkerWebSocket
}

export type WebSocketPairConstructor = new () => WebSocketPairLike

export type WorkerResponse = Response & {
  webSocket?: WorkerWebSocket | null
}

export type WorkerResponseInit = ResponseInit & {
  webSocket?: WorkerWebSocket
}

export function createWorkerUpgradeResponse(clientSocket: WorkerWebSocket): Response {
  const init: WorkerResponseInit = { status: 101, webSocket: clientSocket }
  try {
    return new Response(null, init)
  } catch {
    return { status: 101, webSocket: clientSocket, headers: new Headers() } as unknown as Response
  }
}

export function createDefaultWebSocketPair(): WebSocketPairLike {
  const ctor = (globalThis as { WebSocketPair?: WebSocketPairConstructor }).WebSocketPair
  if (!ctor) throw new Error('websocket_pair_unavailable')
  return new ctor()
}

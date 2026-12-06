import type { ProviderName } from './db/store-types.ts'
import { toUint8Array } from './json.ts'
import { connectGemini } from './upstream-gemini.ts'
import { connectOpenAi } from './upstream-openai.ts'
import type { WorkerResponse, WorkerWebSocket } from './worker-types.ts'

export type VoiceStreamErrorCode =
  | 'permission'
  | 'no-speech'
  | 'aborted'
  | 'network'
  | 'rate-limited'
  | 'quota-exceeded'
  | 'auth-failed'
  | 'unavailable'

export type VoiceServerFrame =
  | { type: 'ready'; sessionId: string; provider: ProviderName; source: 'broker'; sampleRate: 24000 | 16000 }
  | { type: 'interim'; segmentId: string; text: string }
  | { type: 'final'; segmentId: string; text: string }
  | { type: 'done' }
  | { type: 'error'; code: VoiceStreamErrorCode }

export type UpstreamEvent =
  | { type: 'interim'; segmentId: string; text: string }
  | { type: 'final'; segmentId: string; text: string }
  | { type: 'done' }
  | { type: 'error'; code: VoiceStreamErrorCode }

export type UpstreamSession = {
  sendAudio(chunk: Uint8Array): void
  stop(): void
  close(): void
}

export type UpstreamConnectResult = {
  status: number
  webSocket?: WorkerWebSocket | null
}

export type ConnectUpstream = (
  url: string,
  headers: Record<string, string>,
) => Promise<UpstreamConnectResult>

export type ConnectProviderResult =
  | { ok: true; session: UpstreamSession }
  | { ok: false; code: VoiceStreamErrorCode }

export function toHttpOrigin(origin: string): string {
  return origin
    .replace(/^wss:/iu, 'https:')
    .replace(/^ws:/iu, 'http:')
    .replace(/\/+$/u, '')
}

export async function fetchConnectUpstream(
  url: string,
  headers: Record<string, string>,
): Promise<UpstreamConnectResult> {
  const httpUrl = url.replace(/^wss:/iu, 'https:').replace(/^ws:/iu, 'http:')
  const response = await fetch(httpUrl, {
    headers: { ...headers, upgrade: 'websocket' },
  }) as WorkerResponse
  return { status: response.status, webSocket: response.webSocket }
}

export function mapHttpStatusError(status: number): VoiceStreamErrorCode {
  if (status === 401 || status === 403) return 'auth-failed'
  if (status === 402) return 'quota-exceeded'
  if (status === 429) return 'rate-limited'
  if (status >= 500) return 'unavailable'
  return 'network'
}

export function decodeWsMessageText(data: string | ArrayBuffer | ArrayBufferView): string | null {
  if (typeof data === 'string') return data
  const bytes = toUint8Array(data)
  if (!bytes) return null
  try {
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

export function connectUpstreamProvider(options: {
  provider: ProviderName
  apiKey: string
  sampleRate: 24000
  origin?: string
  connectUpstream?: ConnectUpstream
  onEvent: (event: UpstreamEvent) => void
}): Promise<ConnectProviderResult> {
  const connectUpstream = options.connectUpstream ?? fetchConnectUpstream
  if (options.provider === 'openai') {
    return connectOpenAi({ ...options, connectUpstream })
  }
  return connectGemini({ ...options, connectUpstream })
}

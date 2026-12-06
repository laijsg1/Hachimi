import { bytesToBase64, object, string, unrefTimer } from './json.ts'
import {
  decodeWsMessageText,
  mapHttpStatusError,
  toHttpOrigin,
  type ConnectProviderResult,
  type ConnectUpstream,
  type UpstreamConnectResult,
  type UpstreamEvent,
  type VoiceStreamErrorCode,
} from './upstream.ts'

const defaultGeminiOrigin = 'https://generativelanguage.googleapis.com'
const geminiPath = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
const stopWaitTimeoutMs = 5_000
const handshakeTimeoutMs = 10_000

function mapGeminiErrorCode(code?: number, status?: string): VoiceStreamErrorCode {
  const normalized = (status ?? '').toUpperCase()
  if (code === 401 || code === 403 || normalized === 'UNAUTHENTICATED' || normalized === 'PERMISSION_DENIED') {
    return 'auth-failed'
  }
  if (code === 429 || normalized === 'RESOURCE_EXHAUSTED') return 'rate-limited'
  if (code === 503 || normalized === 'UNAVAILABLE') return 'unavailable'
  return 'unavailable'
}

export async function connectGemini(options: {
  apiKey: string
  sampleRate: 24000
  origin?: string
  connectUpstream: ConnectUpstream
  onEvent: (event: UpstreamEvent) => void
}): Promise<ConnectProviderResult> {
  const base = toHttpOrigin(options.origin ?? defaultGeminiOrigin)
  const url = `${base}${geminiPath}`

  let conn: UpstreamConnectResult
  try {
    conn = await options.connectUpstream(url, { 'x-goog-api-key': options.apiKey })
  } catch {
    return { ok: false, code: 'network' }
  }
  if (conn.status !== 101 || !conn.webSocket) {
    return { ok: false, code: mapHttpStatusError(conn.status) }
  }

  const ws = conn.webSocket
  let closed = false
  let setupComplete = false
  let stopRequested = false
  let stopSent = false
  let unfinalizedAudio = false
  let segmentSeq = 1
  let currentFinalized = false
  let stopTimer: ReturnType<typeof setTimeout> | undefined

  function clearStopTimer() {
    if (stopTimer !== undefined) {
      clearTimeout(stopTimer)
      stopTimer = undefined
    }
  }

  function finish(event?: UpstreamEvent) {
    if (closed) return
    closed = true
    clearStopTimer()
    try { ws.close(1000) } catch { /* Socket may already be closed. */ }
    if (event) options.onEvent(event)
  }

  function sendJson(payload: unknown) {
    if (closed) return
    try { ws.send(JSON.stringify(payload)) } catch { finish({ type: 'error', code: 'network' }) }
  }

  return new Promise<ConnectProviderResult>((resolve) => {
    let settled = false
    const handshakeTimer = setTimeout(() => {
      if (settled) return
      settled = true
      finish()
      resolve({ ok: false, code: 'unavailable' })
    }, handshakeTimeoutMs)
    unrefTimer(handshakeTimer)

    function resolveHandshake(result: ConnectProviderResult) {
      if (settled) return
      settled = true
      clearTimeout(handshakeTimer)
      resolve(result)
    }

    function handleMessage(raw: string) {
      let parsed: unknown
      try { parsed = JSON.parse(raw) } catch { return }
      const msg = object(parsed)
      if (!msg) return

      const err = object(msg.error)
      if (err) {
        const code = mapGeminiErrorCode(typeof err.code === 'number' ? err.code : undefined, string(err.status))
        if (!setupComplete) {
          finish()
          resolveHandshake({ ok: false, code })
        } else {
          finish({ type: 'error', code })
        }
        return
      }

      if (msg.setupComplete !== undefined && !setupComplete) {
        setupComplete = true
        resolveHandshake({
          ok: true,
          session: {
            sendAudio(chunk) {
              if (closed || stopRequested || chunk.byteLength === 0) return
              unfinalizedAudio = true
              currentFinalized = false
              sendJson({
                realtimeInput: {
                  audio: {
                    mimeType: `audio/pcm;rate=${options.sampleRate}`,
                    data: bytesToBase64(chunk),
                  },
                },
              })
            },
            stop() {
              if (closed || stopRequested || stopSent) return
              stopRequested = true
              stopSent = true
              sendJson({ realtimeInput: { audioStreamEnd: true } })
              if (!unfinalizedAudio) {
                finish({ type: 'done' })
                return
              }
              stopTimer = setTimeout(() => finish({ type: 'done' }), stopWaitTimeoutMs)
              unrefTimer(stopTimer)
            },
            close() {
              finish()
            },
          },
        })
      }

      const content = object(msg.serverContent)
      if (!content || !setupComplete) return

      const interim = object(content.interimInputTranscription)
      const interimText = string(interim?.text)
      if (interimText !== undefined && !currentFinalized) {
        options.onEvent({ type: 'interim', segmentId: `seg-${segmentSeq}`, text: interimText })
      }

      const final = object(content.inputTranscription)
      const finalText = string(final?.text)
      if (finalText !== undefined) {
        unfinalizedAudio = false
        currentFinalized = true
        options.onEvent({ type: 'final', segmentId: `seg-${segmentSeq}`, text: finalText })
        if (stopRequested) {
          finish({ type: 'done' })
          return
        }
        segmentSeq += 1
      }

      if (content.turnComplete === true && stopRequested) {
        finish({ type: 'done' })
      }
    }

    ws.addEventListener('message', (event) => {
      if (closed || typeof event.data !== 'string') return
      const text = decodeWsMessageText(event.data)
      if (text) handleMessage(text)
    })
    ws.addEventListener('error', () => {
      if (!setupComplete) {
        finish()
        resolveHandshake({ ok: false, code: 'network' })
      } else {
        finish({ type: 'error', code: 'network' })
      }
    })
    ws.addEventListener('close', () => {
      if (!setupComplete) {
        finish()
        resolveHandshake({ ok: false, code: 'network' })
      } else if (!closed) {
        finish({ type: 'error', code: 'network' })
      }
    })
    ws.accept()

    sendJson({
      setup: {
        model: 'models/gemini-3.5-transcribe-live',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: {},
      },
    })
  })
}

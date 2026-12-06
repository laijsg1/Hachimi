import { z } from 'zod'
import type { VoiceStreamErrorCode } from '@hachimi/protocol'
import type { WebSocket } from 'ws'
import type { OutboundWs } from '../security/outbound-ws.ts'
import {
  createPreReadyBuffer, decodeWsText, mapOutboundWsError,
  type VoiceAdapterEvent, type VoiceUpstreamAdapter,
} from './voice-upstream.ts'

const defaultGeminiOrigin = 'wss://generativelanguage.googleapis.com'
const geminiPath = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
const stopWaitTimeoutMs = 5_000

const geminiServerEventSchema = z.object({
  setupComplete: z.unknown().optional(),
  serverContent: z.object({
    interimInputTranscription: z.object({ text: z.string() }).optional(),
    inputTranscription: z.object({ text: z.string() }).optional(),
    turnComplete: z.boolean().optional(),
  }).optional(),
  error: z.object({
    code: z.number().optional(),
    status: z.string().optional(),
  }).optional(),
})

function mapGeminiError(code?: number, status?: string): VoiceStreamErrorCode {
  const normalized = (status ?? '').toUpperCase()
  if (code === 401 || code === 403 || normalized === 'UNAUTHENTICATED' || normalized === 'PERMISSION_DENIED') {
    return 'auth-failed'
  }
  if (code === 429 || normalized === 'RESOURCE_EXHAUSTED') return 'rate-limited'
  if (code === 503 || normalized === 'UNAVAILABLE') return 'unavailable'
  return 'unavailable'
}

export function createGeminiVoiceAdapter(options: {
  apiKey: string
  sampleRate: 24000 | 16000
  outboundWs: OutboundWs
  wsOrigin?: string
  onEvent: (event: VoiceAdapterEvent) => void
}): VoiceUpstreamAdapter {
  const origin = (options.wsOrigin ?? defaultGeminiOrigin).replace(/\/+$/u, '')
  const url = `${origin}${geminiPath}`
  const bytesPerSecond = options.sampleRate * 2
  const preReadyBuffer = createPreReadyBuffer(bytesPerSecond * 3)
  const connectAbort = new AbortController()

  let ws: WebSocket | null = null
  let setupComplete = false
  let stopRequested = false
  let stopSent = false
  let closed = false
  let unfinalizedAudio = false
  let segmentSeq = 1
  let currentFinalized = false
  let stopTimer: ReturnType<typeof setTimeout> | undefined

  function clearStopTimer() {
    if (stopTimer) {
      clearTimeout(stopTimer)
      stopTimer = undefined
    }
  }

  function finish(event?: VoiceAdapterEvent) {
    if (closed) return
    closed = true
    clearStopTimer()
    preReadyBuffer.clear()
    connectAbort.abort()
    const socket = ws
    ws = null
    if (socket) {
      socket.removeAllListeners()
      if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
        socket.close(1000)
      }
    }
    if (event) options.onEvent(event)
  }

  function sendJson(payload: unknown) {
    if (!ws || ws.readyState !== ws.OPEN) return
    ws.send(JSON.stringify(payload))
  }

  function sendAudioChunk(chunk: Buffer) {
    if (closed || !setupComplete) return
    unfinalizedAudio = true
    currentFinalized = false
    sendJson({
      realtimeInput: {
        audio: {
          mimeType: `audio/pcm;rate=${options.sampleRate}`,
          data: chunk.toString('base64'),
        },
      },
    })
  }

  function sendStopFrame() {
    if (stopSent || closed) return
    stopSent = true
    sendJson({ realtimeInput: { audioStreamEnd: true } })
    if (!unfinalizedAudio) {
      finish({ type: 'done' })
      return
    }
    stopTimer = setTimeout(() => {
      finish({ type: 'done' })
    }, stopWaitTimeoutMs).unref()
  }

  function handleMessage(raw: string) {
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      return
    }
    const parsed = geminiServerEventSchema.safeParse(json)
    if (!parsed.success) return
    const msg = parsed.data

    if (msg.error) {
      finish({ type: 'error', code: mapGeminiError(msg.error.code, msg.error.status) })
      return
    }

    if (msg.setupComplete !== undefined && !setupComplete) {
      setupComplete = true
      preReadyBuffer.flush(sendAudioChunk)
      if (stopRequested) sendStopFrame()
    }

    const content = msg.serverContent
    if (!content) return

    if (content.interimInputTranscription !== undefined && !currentFinalized) {
      options.onEvent({
        type: 'interim',
        segmentId: `seg-${segmentSeq}`,
        text: content.interimInputTranscription.text,
      })
    }

    if (content.inputTranscription !== undefined) {
      const segmentId = `seg-${segmentSeq}`
      unfinalizedAudio = false
      currentFinalized = true
      options.onEvent({
        type: 'final',
        segmentId,
        text: content.inputTranscription.text,
      })
      if (stopRequested) {
        finish({ type: 'done' })
        return
      }
      segmentSeq += 1
    }

    if (content.turnComplete && stopRequested) {
      finish({ type: 'done' })
    }
  }

  void options.outboundWs(url, {
    headers: { 'x-goog-api-key': options.apiKey },
    signal: connectAbort.signal,
  }).then((socket) => {
    if (closed) {
      socket.close(1000)
      return
    }
    ws = socket
    socket.on('message', (data, isBinary) => {
      if (isBinary || closed) return
      const text = decodeWsText(data)
      if (text) handleMessage(text)
    })
    socket.on('error', () => finish({ type: 'error', code: 'network' }))
    socket.once('close', () => {
      if (!closed) finish({ type: 'error', code: 'network' })
    })

    sendJson({
      setup: {
        model: 'models/gemini-3.5-transcribe-live',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: {},
      },
    })
  }, (error: unknown) => {
    if (!closed) finish({ type: 'error', code: mapOutboundWsError(error) })
  })

  return {
    sendAudio(chunk: Buffer) {
      if (closed || stopRequested) return
      if (!setupComplete) {
        preReadyBuffer.push(chunk)
        return
      }
      sendAudioChunk(chunk)
    },
    stop() {
      if (closed || stopRequested) return
      stopRequested = true
      if (setupComplete) sendStopFrame()
    },
    close() {
      finish()
    },
  }
}

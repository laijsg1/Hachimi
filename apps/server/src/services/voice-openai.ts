import { z } from 'zod'
import type { VoiceStreamErrorCode } from '@hachimi/protocol'
import type { WebSocket } from 'ws'
import type { OutboundWs } from '../security/outbound-ws.ts'
import {
  createPreReadyBuffer, decodeWsText, mapOutboundWsError,
  type VoiceAdapterEvent, type VoiceUpstreamAdapter,
} from './voice-upstream.ts'

const defaultOpenAiOrigin = 'wss://api.openai.com'
const stopWaitTimeoutMs = 5_000

const openAiServerEventSchema = z.object({
  type: z.string(),
  item_id: z.string().optional(),
  delta: z.string().optional(),
  transcript: z.string().optional(),
  error: z.object({
    type: z.string().optional(),
    code: z.string().optional(),
  }).optional(),
})

type SegmentState = {
  id: string
  accumulated: string
  finalized: boolean
  completed: boolean
  failed: boolean
  transcript?: string
}

function mapOpenAiErrorCode(type?: string, code?: string): VoiceStreamErrorCode {
  const combined = `${type ?? ''} ${code ?? ''}`.toLowerCase()
  if (/invalid_api_key|auth|unauthorized|forbidden/u.test(combined)) return 'auth-failed'
  if (/insufficient_quota|billing/u.test(combined)) return 'quota-exceeded'
  if (/rate_limit|too_many_requests/u.test(combined)) return 'rate-limited'
  if (/server_error|overloaded|unavailable/u.test(combined)) return 'unavailable'
  return 'unavailable'
}

export function createOpenAiVoiceAdapter(options: {
  apiKey: string
  sampleRate: 24000 | 16000
  outboundWs: OutboundWs
  wsOrigin?: string
  onEvent: (event: VoiceAdapterEvent) => void
}): VoiceUpstreamAdapter {
  const origin = (options.wsOrigin ?? defaultOpenAiOrigin).replace(/\/+$/u, '')
  const url = `${origin}/v1/realtime?intent=transcription`
  const bytesPerSecond = options.sampleRate * 2
  const preReadyBuffer = createPreReadyBuffer(bytesPerSecond * 3)
  const commitIntervalBytes = bytesPerSecond * 10
  const minCommitBytes = Math.floor(bytesPerSecond * 0.1)

  const connectAbort = new AbortController()
  const segments = new Map<string, SegmentState>()
  const committedOrder: SegmentState[] = []

  let ws: WebSocket | null = null
  let upstreamReady = false
  let stopRequested = false
  let stopCommitted = false
  let closed = false
  let uncommittedBytes = 0
  let pendingCommits = 0
  let stopTimer: ReturnType<typeof setTimeout> | undefined

  function clearStopTimer() {
    if (stopTimer) {
      clearTimeout(stopTimer)
      stopTimer = undefined
    }
  }

  function getSegment(itemId: string): SegmentState {
    let segment = segments.get(itemId)
    if (!segment) {
      segment = { id: itemId, accumulated: '', finalized: false, completed: false, failed: false }
      segments.set(itemId, segment)
    }
    return segment
  }

  function flushCompletedFinals() {
    while (committedOrder.length > 0 && committedOrder[0]!.completed) {
      const head = committedOrder.shift()!
      if (!head.failed && head.transcript !== undefined) {
        options.onEvent({ type: 'final', segmentId: head.id, text: head.transcript })
      }
    }
  }

  function flushRemainingCompletedOnTimeout() {
    for (const segment of committedOrder.splice(0)) {
      if (segment.completed && !segment.failed && segment.transcript !== undefined) {
        options.onEvent({ type: 'final', segmentId: segment.id, text: segment.transcript })
      }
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

  function maybeFinishStop() {
    if (!stopRequested || !stopCommitted || closed) return
    if (pendingCommits > 0 || committedOrder.length > 0) return
    finish({ type: 'done' })
  }

  function sendJson(payload: unknown) {
    if (!ws || ws.readyState !== ws.OPEN) return
    ws.send(JSON.stringify(payload))
  }

  function sendAudioChunk(chunk: Buffer) {
    if (closed || !upstreamReady) return
    sendJson({ type: 'input_audio_buffer.append', audio: chunk.toString('base64') })
    uncommittedBytes += chunk.byteLength
    if (uncommittedBytes >= commitIntervalBytes) {
      sendJson({ type: 'input_audio_buffer.commit' })
      uncommittedBytes = 0
      pendingCommits += 1
    }
  }

  function commitOnStop() {
    if (stopCommitted || closed) return
    stopCommitted = true
    if (uncommittedBytes >= minCommitBytes) {
      sendJson({ type: 'input_audio_buffer.commit' })
      uncommittedBytes = 0
      pendingCommits += 1
    } else {
      uncommittedBytes = 0
    }
    if (pendingCommits === 0 && committedOrder.length === 0) {
      finish({ type: 'done' })
      return
    }
    stopTimer = setTimeout(() => {
      flushRemainingCompletedOnTimeout()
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
    const parsed = openAiServerEventSchema.safeParse(json)
    if (!parsed.success) return
    const msg = parsed.data

    switch (msg.type) {
      case 'input_audio_buffer.committed': {
        pendingCommits = Math.max(0, pendingCommits - 1)
        if (msg.item_id) {
          const segment = getSegment(msg.item_id)
          if (!committedOrder.includes(segment)) committedOrder.push(segment)
        }
        maybeFinishStop()
        break
      }
      case 'conversation.item.input_audio_transcription.delta': {
        if (!msg.item_id || typeof msg.delta !== 'string') break
        const segment = getSegment(msg.item_id)
        if (segment.finalized) break
        segment.accumulated += msg.delta
        options.onEvent({ type: 'interim', segmentId: msg.item_id, text: segment.accumulated })
        break
      }
      case 'conversation.item.input_audio_transcription.completed': {
        if (!msg.item_id || typeof msg.transcript !== 'string') break
        const segment = getSegment(msg.item_id)
        if (!committedOrder.includes(segment) && !segment.completed) committedOrder.push(segment)
        segment.finalized = true
        segment.completed = true
        segment.transcript = msg.transcript
        flushCompletedFinals()
        maybeFinishStop()
        break
      }
      case 'conversation.item.input_audio_transcription.failed': {
        const code = msg.error ? mapOpenAiErrorCode(msg.error.type, msg.error.code) : undefined
        if (code === 'auth-failed' || code === 'quota-exceeded' || code === 'rate-limited') {
          finish({ type: 'error', code })
          break
        }
        if (msg.item_id) {
          const segment = getSegment(msg.item_id)
          segment.finalized = true
          segment.completed = true
          segment.failed = true
          flushCompletedFinals()
        }
        maybeFinishStop()
        break
      }
      case 'error': {
        finish({ type: 'error', code: mapOpenAiErrorCode(msg.error?.type, msg.error?.code) })
        break
      }
    }
  }

  void options.outboundWs(url, {
    headers: { authorization: `Bearer ${options.apiKey}` },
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
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: 'gpt-live-transcribe' },
            turn_detection: null,
          },
        },
      },
    })
    upstreamReady = true
    preReadyBuffer.flush(sendAudioChunk)
    if (stopRequested) commitOnStop()
  }, (error: unknown) => {
    if (!closed) finish({ type: 'error', code: mapOutboundWsError(error) })
  })

  return {
    sendAudio(chunk: Buffer) {
      if (closed || stopRequested) return
      if (!upstreamReady) {
        preReadyBuffer.push(chunk)
        return
      }
      sendAudioChunk(chunk)
    },
    stop() {
      if (closed || stopRequested) return
      stopRequested = true
      if (upstreamReady) commitOnStop()
    },
    close() {
      finish()
    },
  }
}

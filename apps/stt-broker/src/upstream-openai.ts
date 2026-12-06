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

const defaultOpenAiOrigin = 'https://api.openai.com'
const stopWaitTimeoutMs = 5_000

type OpenAiSegment = {
  id: string
  accumulated: string
  finalized: boolean
  completed: boolean
  failed: boolean
  transcript?: string
}

function mapOpenAiErrorCode(type?: string, code?: string, message?: string): VoiceStreamErrorCode {
  const combined = `${type ?? ''} ${code ?? ''} ${message ?? ''}`.toLowerCase()
  if (/invalid_api_key|auth|unauthorized|forbidden/u.test(combined)) return 'auth-failed'
  if (/insufficient_quota|billing/u.test(combined)) return 'quota-exceeded'
  if (/rate_limit|too_many_requests/u.test(combined)) return 'rate-limited'
  if (/server_error|overloaded|unavailable/u.test(combined)) return 'unavailable'
  return 'unavailable'
}

export async function connectOpenAi(options: {
  apiKey: string
  sampleRate: 24000
  origin?: string
  connectUpstream: ConnectUpstream
  onEvent: (event: UpstreamEvent) => void
}): Promise<ConnectProviderResult> {
  const base = toHttpOrigin(options.origin ?? defaultOpenAiOrigin)
  const url = `${base}/v1/realtime?intent=transcription`

  let conn: UpstreamConnectResult
  try {
    conn = await options.connectUpstream(url, { authorization: `Bearer ${options.apiKey}` })
  } catch {
    return { ok: false, code: 'network' }
  }
  if (conn.status !== 101 || !conn.webSocket) {
    return { ok: false, code: mapHttpStatusError(conn.status) }
  }

  const ws = conn.webSocket
  const bytesPerSecond = options.sampleRate * 2
  const commitIntervalBytes = bytesPerSecond * 10
  const minCommitBytes = Math.floor(bytesPerSecond * 0.1)
  const segments = new Map<string, OpenAiSegment>()
  const committedOrder: OpenAiSegment[] = []

  let closed = false
  let stopRequested = false
  let stopCommitted = false
  let uncommittedBytes = 0
  let pendingCommits = 0
  let stopTimer: ReturnType<typeof setTimeout> | undefined

  function clearStopTimer() {
    if (stopTimer !== undefined) {
      clearTimeout(stopTimer)
      stopTimer = undefined
    }
  }

  function getSegment(itemId: string): OpenAiSegment {
    let segment = segments.get(itemId)
    if (!segment) {
      segment = { id: itemId, accumulated: '', finalized: false, completed: false, failed: false }
      segments.set(itemId, segment)
    }
    return segment
  }

  function flushCompletedFinals() {
    while (committedOrder.length > 0 && committedOrder[0]?.completed) {
      const head = committedOrder.shift()
      if (head && !head.failed && head.transcript !== undefined) {
        options.onEvent({ type: 'final', segmentId: head.id, text: head.transcript })
      }
    }
  }

  function flushRemainingOnTimeout() {
    for (const segment of committedOrder.splice(0)) {
      if (segment.completed && !segment.failed && segment.transcript !== undefined) {
        options.onEvent({ type: 'final', segmentId: segment.id, text: segment.transcript })
      }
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

  function maybeFinishStop() {
    if (!stopRequested || !stopCommitted || closed) return
    if (pendingCommits > 0 || committedOrder.length > 0) return
    finish({ type: 'done' })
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
      flushRemainingOnTimeout()
      finish({ type: 'done' })
    }, stopWaitTimeoutMs)
    unrefTimer(stopTimer)
  }

  function handleMessage(raw: string) {
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { return }
    const msg = object(parsed)
    if (!msg) return
    const type = string(msg.type)
    const itemId = string(msg.item_id)

    switch (type) {
      case 'input_audio_buffer.committed': {
        pendingCommits = Math.max(0, pendingCommits - 1)
        if (itemId) {
          const segment = getSegment(itemId)
          if (!committedOrder.includes(segment)) committedOrder.push(segment)
        }
        maybeFinishStop()
        break
      }
      case 'conversation.item.input_audio_transcription.delta': {
        const delta = string(msg.delta)
        if (!itemId || delta === undefined) break
        const segment = getSegment(itemId)
        if (segment.finalized) break
        segment.accumulated += delta
        options.onEvent({ type: 'interim', segmentId: itemId, text: segment.accumulated })
        break
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const transcript = string(msg.transcript)
        if (!itemId || transcript === undefined) break
        const segment = getSegment(itemId)
        if (!committedOrder.includes(segment) && !segment.completed) committedOrder.push(segment)
        segment.finalized = true
        segment.completed = true
        segment.transcript = transcript
        flushCompletedFinals()
        maybeFinishStop()
        break
      }
      case 'conversation.item.input_audio_transcription.failed': {
        const err = object(msg.error)
        console.error('[stt-broker:openai] transcription_failed', {
          errorType: string(err?.type),
          errorCode: string(err?.code),
          param: string(err?.param),
        })
        const code = err ? mapOpenAiErrorCode(string(err.type), string(err.code), string(err.message)) : undefined
        if (code === 'auth-failed' || code === 'quota-exceeded' || code === 'rate-limited') {
          finish({ type: 'error', code })
          break
        }
        if (itemId) {
          const segment = getSegment(itemId)
          segment.finalized = true
          segment.completed = true
          segment.failed = true
          flushCompletedFinals()
        }
        maybeFinishStop()
        break
      }
      case 'error': {
        const err = object(msg.error)
        console.error('[stt-broker:openai] server_error', {
          errorType: string(err?.type),
          errorCode: string(err?.code),
          param: string(err?.param),
        })
        finish({ type: 'error', code: mapOpenAiErrorCode(string(err?.type), string(err?.code), string(err?.message)) })
        break
      }
    }
  }

  ws.addEventListener('message', (event) => {
    if (closed || typeof event.data !== 'string') return
    const text = decodeWsMessageText(event.data)
    if (text) handleMessage(text)
  })
  ws.addEventListener('error', () => finish({ type: 'error', code: 'network' }))
  ws.addEventListener('close', () => {
    if (!closed) finish({ type: 'error', code: 'network' })
  })
  ws.accept()

  sendJson({
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: options.sampleRate },
          transcription: { model: 'gpt-live-transcribe' },
          turn_detection: null,
        },
      },
    },
  })

  return {
    ok: true,
    session: {
      sendAudio(chunk) {
        if (closed || stopRequested || chunk.byteLength === 0) return
        sendJson({ type: 'input_audio_buffer.append', audio: bytesToBase64(chunk) })
        uncommittedBytes += chunk.byteLength
        if (uncommittedBytes >= commitIntervalBytes) {
          sendJson({ type: 'input_audio_buffer.commit' })
          uncommittedBytes = 0
          pendingCommits += 1
        }
      },
      stop() {
        if (closed || stopRequested) return
        stopRequested = true
        commitOnStop()
      },
      close() {
        finish()
      },
    },
  }
}

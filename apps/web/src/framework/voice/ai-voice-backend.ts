import { voiceServerFrameSchema } from '@hachimi/protocol'
import { gatewayOrigin } from '../gateway-origin.ts'
import { getI18nSnapshot } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'
import { createGatewayApi, GatewayError } from '../sync/gateway-api.ts'
import { createPcmRingBuffer, isAudioCaptureSupported, startAudioCapture, VOICE_SAMPLE_RATE } from './audio-capture.ts'
import type { Capture, VoiceBackend, VoiceCaptureCallbacks } from './voice-controller.ts'

const clientStopSafetyTimeoutMs = 8_000

function resolvedSpeechLocale() {
  const { preference, speechLocale } = getI18nSnapshot()
  return preference !== 'system' ? speechLocale : (navigator.language || speechLocale)
}

export function isSpeechSynthesisSupported(): boolean {
  return typeof window !== 'undefined'
    && Boolean(window.speechSynthesis)
    && typeof SpeechSynthesisUtterance === 'function'
}

function createBrowserSpeechSynthesis(onSpeechEnd: () => void): Pick<VoiceBackend, 'speak' | 'stopSpeaking'> {
  if (typeof window === 'undefined') return {}
  const synthesis = window.speechSynthesis
  if (!synthesis) return {}
  let utterance: SpeechSynthesisUtterance | undefined
  return {
    speak: isSpeechSynthesisSupported()
      ? (text: string) => {
          const current = new SpeechSynthesisUtterance(text)
          current.lang = resolvedSpeechLocale()
          utterance = current
          current.onend = current.onerror = () => {
            if (utterance === current) {
              utterance = undefined
              onSpeechEnd()
            }
          }
          synthesis.speak(current)
        }
      : undefined,
    stopSpeaking: () => {
      if (!utterance) return
      utterance = undefined
      synthesis.cancel()
      onSpeechEnd()
    },
  }
}

function voiceSocketUrl(serverUrl: string, ticket: string): string {
  const url = new URL('/api/voice/stream', gatewayOrigin(serverUrl))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('ticket', ticket)
  return url.toString()
}

export function createAiVoiceBackend(options: {
  getConnection: () => ScopedConnection
  onSpeechEnd: () => void
  isSupported?: () => boolean
  startCapture?: typeof startAudioCapture
  createWebSocket?: (url: string) => WebSocket
}): VoiceBackend {
  const supported = options.isSupported ?? isAudioCaptureSupported
  const captureAudio = options.startCapture ?? startAudioCapture
  const openSocket = options.createWebSocket ?? ((url: string) => new WebSocket(url))
  const speech = createBrowserSpeechSynthesis(options.onSpeechEnd)

  function createCapture(callbacks: VoiceCaptureCallbacks): Capture {
    const life = new AbortController()
    const ring = createPcmRingBuffer()
    let audio: ReturnType<typeof startAudioCapture> | undefined
    let socket: WebSocket | undefined
    let ready = false
    let stopRequested = false
    let finished = false
    let stopTimer: ReturnType<typeof setTimeout> | undefined

    function clearStopTimer() {
      if (stopTimer) {
        clearTimeout(stopTimer)
        stopTimer = undefined
      }
    }

    function teardownSocket(sendCancel: boolean) {
      clearStopTimer()
      const current = socket
      socket = undefined
      if (!current) return
      current.onopen = current.onmessage = current.onerror = current.onclose = null
      if (sendCancel && current.readyState === WebSocket.OPEN) {
        try { current.send(JSON.stringify({ type: 'cancel' })) } catch { /* socket may be closing */ }
      }
      if (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING) {
        try { current.close(1000) } catch { /* ignore */ }
      }
    }

    function sendStopFrame() {
      if (!socket || socket.readyState !== WebSocket.OPEN) return
      try {
        socket.send(JSON.stringify({ type: 'stop' }))
      } catch {
        if (!finished) {
          finished = true
          teardownSocket(false)
          callbacks.error('network')
        }
        return
      }
      clearStopTimer()
      stopTimer = setTimeout(() => {
        if (finished) return
        finished = true
        teardownSocket(false)
        callbacks.done()
      }, clientStopSafetyTimeoutMs)
    }

    function fail(code: string) {
      if (finished) return
      finished = true
      life.abort()
      ring.clear()
      audio?.abort()
      teardownSocket(false)
      callbacks.error(code)
    }

    function start() {
      if (finished) return
      const connection = options.getConnection()
      if (!connection.bearerToken) {
        fail('unavailable')
        return
      }

      // Synchronously start audio capture inside the click handler stack (critical for iOS WKWebView)
      audio = captureAudio({
        onFrame(frame) {
          if (finished || stopRequested) return
          if (!ready || !socket || socket.readyState !== WebSocket.OPEN) {
            ring.push(frame)
            return
          }
          try {
            socket.send(frame)
          } catch {
            fail('network')
          }
        },
        onError(code) {
          fail(code)
        },
        onInterrupted() {
          if (!finished) callbacks.interrupted()
        },
      })

      const api = createGatewayApi(
        connection.serverUrl,
        connection.bearerToken,
        life.signal,
        connection.onUnauthorized,
      )

      void api.ticket().then(({ ticket }) => {
        if (finished || life.signal.aborted) return
        const ws = openSocket(voiceSocketUrl(connection.serverUrl, ticket))
        ws.binaryType = 'arraybuffer'
        socket = ws

        ws.onopen = () => {
          if (finished || socket !== ws) return
          try {
            ws.send(JSON.stringify({ type: 'start', sampleRate: VOICE_SAMPLE_RATE }))
          } catch {
            fail('network')
          }
        }

        ws.onmessage = (event: MessageEvent<unknown>) => {
          if (finished || socket !== ws || typeof event.data !== 'string') return
          let parsedJson: unknown
          try {
            parsedJson = JSON.parse(event.data)
          } catch {
            return
          }
          const parsed = voiceServerFrameSchema.safeParse(parsedJson)
          if (!parsed.success) return
          const frame = parsed.data

          if (frame.type === 'ready') {
            ready = true
            callbacks.ready({ provider: frame.provider, source: frame.source })
            ring.flush((pcm) => {
              if (ws.readyState === WebSocket.OPEN) ws.send(pcm)
            })
            if (stopRequested) sendStopFrame()
            return
          }
          if (frame.type === 'interim') {
            callbacks.interim(frame.segmentId, frame.text)
            return
          }
          if (frame.type === 'final') {
            callbacks.final(frame.segmentId, frame.text)
            return
          }
          if (frame.type === 'done') {
            finished = true
            life.abort()
            ring.clear()
            audio?.stop()
            teardownSocket(false)
            callbacks.done()
            return
          }
          if (frame.type === 'error') {
            fail(frame.code)
          }
        }

        ws.onerror = () => {
          if (!finished && socket === ws) fail('network')
        }

        ws.onclose = () => {
          if (!finished && socket === ws) fail('network')
        }
      }, (error: unknown) => {
        if (finished || life.signal.aborted) return
        if (error instanceof GatewayError && error.status === 401) {
          fail('auth-failed')
        } else {
          fail('network')
        }
      })
    }

    return {
      start,
      stop() {
        if (finished || stopRequested) return
        stopRequested = true
        audio?.stop()
        if (ready && socket?.readyState === WebSocket.OPEN) {
          sendStopFrame()
        }
      },
      abort() {
        if (finished) return
        finished = true
        life.abort()
        ring.clear()
        audio?.abort()
        teardownSocket(true)
      },
      get tracks() {
        return audio?.tracks() ?? []
      },
    }
  }

  return {
    capture: supported() ? createCapture : undefined,
    ...speech,
  }
}

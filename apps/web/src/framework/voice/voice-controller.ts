import type { VoiceStreamErrorCode, VoiceUpstreamProvider } from '@hachimi/protocol'
import type { VoiceDraftFrame } from './voice-draft.ts'

export type VoiceError = VoiceStreamErrorCode
export type VoicePhase = 'idle' | 'connecting' | 'listening' | 'finalizing'
export type VoiceActiveSource = {
  provider: VoiceUpstreamProvider
  source: 'custom' | 'broker'
}

export type VoiceState = {
  phase: VoicePhase
  listening: boolean
  error: VoiceError | null
  activeSource: VoiceActiveSource | null
}

export type VoiceCaptureCallbacks = {
  ready: (source: VoiceActiveSource) => void
  interim: (segmentId: string, text: string) => void
  final: (segmentId: string, text: string) => void
  done: () => void
  interrupted: () => void
  error: (code: string) => void
}

export type Capture = {
  start?: () => void
  stop: () => void
  abort: () => void
  tracks?: Iterable<{ stop: () => void }>
}

export type VoiceBackend = {
  capture?: (callbacks: VoiceCaptureCallbacks) => Capture
  speak?: (text: string) => void
  stopSpeaking?: () => void
}

export const idleVoiceState: VoiceState = {
  phase: 'idle',
  listening: false,
  error: null,
  activeSource: null,
}

export function voiceError(code: string): VoiceError {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
    case 'permission':
      return 'permission'
    case 'no-speech':
      return 'no-speech'
    case 'AbortError':
    case 'aborted':
      return 'aborted'
    case 'NetworkError':
    case 'network':
      return 'network'
    case 'rate-limited':
      return 'rate-limited'
    case 'quota-exceeded':
      return 'quota-exceeded'
    case 'auth-failed':
      return 'auth-failed'
    default:
      return 'unavailable'
  }
}

export function createVoiceController(
  backend: VoiceBackend,
  update: (state: VoiceState) => void,
  onFrame: (frame: VoiceDraftFrame) => void,
) {
  let current: Capture | undefined
  let captureGeneration = 0
  let phase: VoicePhase = 'idle'
  let activeSource: VoiceActiveSource | null = null

  function finish(error: VoiceError | null, abort: boolean) {
    captureGeneration += 1
    const capture = current
    current = undefined
    phase = 'idle'
    activeSource = null
    if (abort) capture?.abort()
    for (const track of capture?.tracks ?? []) track.stop()
    update({ phase: 'idle', listening: false, error, activeSource: null })
  }

  function stopSpeaking() {
    backend.stopSpeaking?.()
  }

  function stop() {
    if (!current || phase === 'finalizing' || phase === 'idle') return
    phase = 'finalizing'
    update({ phase: 'finalizing', listening: true, error: null, activeSource })
    try {
      current.stop()
    } catch (error) {
      finish(voiceError(error instanceof Error ? error.name : ''), true)
    }
  }

  return {
    supported: Boolean(backend.capture),
    get captureGeneration() {
      return captureGeneration
    },
    start() {
      if (!backend.capture || current) return
      stopSpeaking()
      const generation = ++captureGeneration
      phase = 'connecting'
      activeSource = null
      try {
        current = backend.capture({
          ready(source) {
            if (generation !== captureGeneration || !current) return
            activeSource = source
            if (phase === 'connecting') phase = 'listening'
            update({ phase, listening: true, error: null, activeSource })
          },
          interim(segmentId, text) {
            if (generation !== captureGeneration || !current) return
            onFrame({ type: 'interim', segmentId, text })
          },
          final(segmentId, text) {
            if (generation !== captureGeneration || !current) return
            onFrame({ type: 'final', segmentId, text })
          },
          done() {
            if (generation === captureGeneration) finish(null, false)
          },
          interrupted() {
            if (generation === captureGeneration) stop()
          },
          error(code) {
            if (generation === captureGeneration) finish(voiceError(code), true)
          },
        })
        update({ phase: 'connecting', listening: true, error: null, activeSource: null })
        current.start?.()
      } catch (error) {
        finish(voiceError(error instanceof Error ? error.name : ''), true)
      }
    },
    stop,
    cancel() {
      finish(null, true)
      stopSpeaking()
    },
    speak: backend.speak
      ? (text: string) => {
          finish(null, true)
          stopSpeaking()
          backend.speak?.(text)
        }
      : undefined,
    stopSpeaking: backend.stopSpeaking ? stopSpeaking : undefined,
  }
}

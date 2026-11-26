export type VoiceError = 'permission' | 'no-speech' | 'aborted' | 'network' | 'unavailable'
export type VoiceState = { listening: boolean; error: VoiceError | null }

export type Capture = {
  start: () => void
  abort: () => void
  tracks?: Iterable<{ stop: () => void }>
}
export type VoiceBackend = {
  capture?: (callbacks: { result: (text: string) => void; error: (code: string) => void; end: () => void }) => Capture
  speak?: (text: string) => void
  stopSpeaking?: () => void
}

export function voiceError(code: string): VoiceError {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
    case 'NotAllowedError':
    case 'SecurityError': return 'permission'
    case 'no-speech': return 'no-speech'
    case 'AbortError':
    case 'aborted': return 'aborted'
    case 'NetworkError':
    case 'network': return 'network'
    default: return 'unavailable'
  }
}

export function createVoiceController(backend: VoiceBackend, update: (state: VoiceState) => void, transcript: (text: string) => void) {
  let current: Capture | undefined
  let captureGeneration = 0

  function finish(error: VoiceError | null, abort: boolean) {
    captureGeneration++
    const capture = current
    current = undefined
    if (abort) capture?.abort()
    for (const track of capture?.tracks ?? []) track.stop()
    update({ listening: false, error })
  }

  function stopSpeaking() { backend.stopSpeaking?.() }

  return {
    supported: Boolean(backend.capture),
    get captureGeneration() { return captureGeneration },
    start() {
      if (!backend.capture || current) return
      stopSpeaking()
      const generation = ++captureGeneration
      try {
        current = backend.capture({
          result(text) {
            if (generation === captureGeneration && text.trim()) transcript(text.trim())
          },
          error(code) {
            if (generation === captureGeneration) finish(voiceError(code), true)
          },
          end() {
            if (generation === captureGeneration) finish(null, false)
          },
        })
        update({ listening: true, error: null })
        current.start()
      } catch (error) {
        finish(voiceError(error instanceof Error ? error.name : ''), true)
      }
    },
    cancel() {
      finish(null, true)
      stopSpeaking()
    },
    speak: backend.speak ? (text: string) => {
      finish(null, true)
      stopSpeaking()
      backend.speak?.(text)
    } : undefined,
    stopSpeaking: backend.stopSpeaking ? stopSpeaking : undefined,
  }
}

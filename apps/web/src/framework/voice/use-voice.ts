import { useEffect, useRef, useState } from 'react'
import { getI18nSnapshot } from '../i18n/index.ts'
import { nativeAppState, subscribeNativeConnection } from '../native/app-lifecycle.ts'
import { createVoiceController } from './voice-controller.ts'
import type { VoiceBackend, VoiceState } from './voice-controller.ts'

function resolvedSpeechLocale() {
  const { preference, speechLocale } = getI18nSnapshot()
  return preference !== 'system' ? speechLocale : (navigator.language || speechLocale)
}

type RecognitionResult = { isFinal: boolean; 0: { transcript: string } }
type Recognition = {
  lang: string
  continuous: boolean
  interimResults: boolean
  start: () => void
  abort: () => void
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  onresult: ((event: { resultIndex: number; results: ArrayLike<RecognitionResult> }) => void) | null
}

function browserVoice(onSpeechEnd: () => void): VoiceBackend {
  const host = window as Window & {
    SpeechRecognition?: new () => Recognition
    webkitSpeechRecognition?: new () => Recognition
  }
  const Recognition = host.SpeechRecognition ?? host.webkitSpeechRecognition
  const synthesis = host.speechSynthesis
  let utterance: SpeechSynthesisUtterance | undefined
  return {
    capture: Recognition && ((callbacks) => {
      const recognition = new Recognition()
      recognition.lang = resolvedSpeechLocale()
      recognition.continuous = false
      recognition.interimResults = false
      recognition.onerror = ({ error }) => callbacks.error(error)
      recognition.onend = callbacks.end
      recognition.onresult = ({ results, resultIndex }) => {
        const text = Array.from(results).slice(resultIndex).filter(({ isFinal }) => isFinal)
          .map((result) => result[0].transcript).join(' ')
        callbacks.result(text)
      }
      return {
        start: () => recognition.start(),
        abort: () => {
          recognition.onerror = recognition.onend = recognition.onresult = null
          try { recognition.abort() } catch { return }
        },
      }
    }),
    speak: synthesis && typeof SpeechSynthesisUtterance === 'function'
      ? (text) => {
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
      } : undefined,
    stopSpeaking: synthesis ? () => {
      utterance = undefined
      synthesis.cancel()
      onSpeechEnd()
    } : undefined,
  }
}

export function useVoice(route: number, onTranscript: (text: string) => void) {
  const transcript = useRef(onTranscript)
  transcript.current = onTranscript
  const [state, setState] = useState<VoiceState>({ listening: false, error: null })
  const [speakingId, setSpeakingId] = useState<string | null>(null)
  const [controller] = useState(() => createVoiceController(browserVoice(() => setSpeakingId(null)), setState, (text) => transcript.current(text)))

  useEffect(() => {
    const life = new AbortController()
    const { signal } = life
    function hide() {
      if (document.visibilityState === 'hidden') controller.cancel()
    }
    document.addEventListener('visibilitychange', hide, { signal })
    window.addEventListener('pagehide', controller.cancel, { signal })
    subscribeNativeConnection(() => {
      if (nativeAppState() === false) controller.cancel()
    }, signal)
    return () => {
      life.abort()
      controller.cancel()
    }
  }, [controller])

  useEffect(() => () => controller.cancel(), [controller, route])

  function speak(id: string, text: string) {
    controller.speak?.(text)
    setSpeakingId(id)
  }

  return {
    supported: controller.supported,
    get captureGeneration() { return controller.captureGeneration },
    start: controller.start,
    cancel: controller.cancel,
    stopSpeaking: controller.stopSpeaking,
    ...state,
    speakingId,
    speak: controller.speak ? speak : undefined,
  }
}

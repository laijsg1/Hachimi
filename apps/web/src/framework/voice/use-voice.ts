import { useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { nativeAppState, subscribeNativeConnection } from '../native/app-lifecycle.ts'
import type { ScopedConnection } from '../storage.ts'
import { createAiVoiceBackend } from './ai-voice-backend.ts'
import { createVoiceController, idleVoiceState } from './voice-controller.ts'
import type { VoiceState } from './voice-controller.ts'
import { applyVoiceDraftFrame, createVoiceDraft } from './voice-draft.ts'
import type { VoiceDraftFrame, VoiceDraftState } from './voice-draft.ts'

export function useVoice({
  route,
  connection,
  enabled,
  draft,
  setDraft,
}: {
  route: number
  connection: ScopedConnection
  enabled: boolean
  draft: string
  setDraft: Dispatch<SetStateAction<string>>
}) {
  const latestDraftRef = useRef(draft)
  latestDraftRef.current = draft
  const setDraftRef = useRef(setDraft)
  setDraftRef.current = setDraft
  const connectionRef = useRef(connection)
  connectionRef.current = connection

  const draftStateRef = useRef<VoiceDraftState>(createVoiceDraft(''))
  const appliedFrameRef = useRef<{ token: object; draft: string } | null>(null)

  const [state, setState] = useState<VoiceState>(idleVoiceState)
  const [speakingId, setSpeakingId] = useState<string | null>(null)

  const [controller] = useState(() => createVoiceController(
    createAiVoiceBackend({
      getConnection: () => connectionRef.current,
      onSpeechEnd: () => setSpeakingId(null),
    }),
    setState,
    (frame: VoiceDraftFrame) => {
      const token = {}
      setDraftRef.current((current) => {
        if (appliedFrameRef.current?.token === token) {
          return appliedFrameRef.current.draft
        }
        const next = applyVoiceDraftFrame(draftStateRef.current, current, frame)
        draftStateRef.current = next.state
        appliedFrameRef.current = { token, draft: next.draft }
        return next.draft
      })
    },
  ))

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

  useEffect(() => () => controller.cancel(), [controller, route, connection.serverUrl, connection.bearerToken])

  useEffect(() => {
    if (!enabled) controller.cancel()
  }, [controller, enabled])

  function start() {
    if (!enabled) return
    draftStateRef.current = createVoiceDraft(latestDraftRef.current)
    appliedFrameRef.current = null
    controller.start()
  }

  function speak(id: string, text: string) {
    controller.speak?.(text)
    setSpeakingId(id)
  }

  return {
    supported: enabled && controller.supported,
    get captureGeneration() {
      return controller.captureGeneration
    },
    start,
    stop: controller.stop,
    cancel: controller.cancel,
    stopSpeaking: controller.stopSpeaking,
    ...state,
    speakingId,
    speak: controller.speak ? speak : undefined,
  }
}

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { nativeAppState, subscribeNativeConnection } from '../native/app-lifecycle.ts'
import type { ScopedConnection } from '../storage.ts'
import { createAiVoiceBackend, isSpeechSynthesisSupported } from './ai-voice-backend.ts'
import { createVoiceController, idleVoiceState } from './voice-controller.ts'
import type { VoiceState } from './voice-controller.ts'
import { applyVoiceDraftFrame, createVoiceDraft } from './voice-draft.ts'
import type { VoiceDraftFrame, VoiceDraftState } from './voice-draft.ts'

export { isSpeechSynthesisSupported }

export type VoiceSessionState = VoiceState & {
  supported: boolean
}

export type VoiceSession = {
  getState: () => VoiceSessionState
  subscribeState: (listener: () => void) => () => void
  getSpeakingId: () => string | null
  subscribeSpeakingId: (listener: () => void) => () => void
  getCaptureGeneration: () => number
  isListening: () => boolean
  start: () => void
  stop: () => void
  cancel: () => void
  stopSpeaking: (() => void) | undefined
  speak: ((id: string, text: string) => void) | undefined
}

function sameVoiceState(a: VoiceState, b: VoiceState): boolean {
  return a.phase === b.phase
    && a.listening === b.listening
    && a.error === b.error
    && a.activeSource?.provider === b.activeSource?.provider
    && a.activeSource?.source === b.activeSource?.source
}

function buildStateSnapshot(supported: boolean, voiceState: VoiceState): VoiceSessionState {
  return {
    supported,
    phase: voiceState.phase,
    listening: voiceState.listening,
    error: voiceState.error,
    activeSource: voiceState.activeSource,
  }
}

export function useVoiceSession({
  route,
  connection,
  enabled,
  getDraft,
  setDraft,
}: {
  route: number
  connection: ScopedConnection
  enabled: boolean
  getDraft: () => string
  setDraft: Dispatch<SetStateAction<string>>
}): VoiceSession {
  const getDraftRef = useRef(getDraft)
  getDraftRef.current = getDraft
  const setDraftRef = useRef(setDraft)
  setDraftRef.current = setDraft
  const connectionRef = useRef(connection)
  connectionRef.current = connection
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

  const draftStateRef = useRef<VoiceDraftState>(createVoiceDraft(''))
  const appliedFrameRef = useRef<{ token: object; draft: string } | null>(null)

  const [internal] = useState(() => {
    let voiceState: VoiceState = idleVoiceState
    let enabledSnapshot = enabled
    let speakingId: string | null = null
    const stateListeners = new Set<() => void>()
    const speakingListeners = new Set<() => void>()

    function notifyState() {
      for (const listener of stateListeners) listener()
    }

    function notifySpeaking() {
      for (const listener of speakingListeners) listener()
    }

    function setSpeakingId(next: string | null) {
      if (next === speakingId) return
      speakingId = next
      notifySpeaking()
    }

    let stateSnapshot: VoiceSessionState = buildStateSnapshot(false, voiceState)

    const controller = createVoiceController(
      createAiVoiceBackend({
        getConnection: () => connectionRef.current,
        onSpeechEnd: () => setSpeakingId(null),
      }),
      (nextState) => {
        if (sameVoiceState(voiceState, nextState)) return
        voiceState = nextState
        stateSnapshot = buildStateSnapshot(enabledSnapshot && controller.supported, voiceState)
        notifyState()
      },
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
    )

    stateSnapshot = buildStateSnapshot(enabledSnapshot && controller.supported, voiceState)

    function start() {
      if (!enabledRef.current) return
      draftStateRef.current = createVoiceDraft(getDraftRef.current())
      appliedFrameRef.current = null
      controller.start()
    }

    function speak(id: string, text: string) {
      controller.speak?.(text)
      setSpeakingId(id)
    }

    const session: VoiceSession = {
      getState: () => stateSnapshot,
      subscribeState: (listener) => {
        stateListeners.add(listener)
        return () => { stateListeners.delete(listener) }
      },
      getSpeakingId: () => speakingId,
      subscribeSpeakingId: (listener) => {
        speakingListeners.add(listener)
        return () => { speakingListeners.delete(listener) }
      },
      getCaptureGeneration: () => controller.captureGeneration,
      isListening: () => voiceState.listening,
      start,
      stop: controller.stop,
      cancel: controller.cancel,
      stopSpeaking: controller.stopSpeaking,
      speak: controller.speak ? speak : undefined,
    }

    return {
      session,
      setEnabled(nextEnabled: boolean) {
        if (nextEnabled === enabledSnapshot) return
        enabledSnapshot = nextEnabled
        stateSnapshot = buildStateSnapshot(enabledSnapshot && controller.supported, voiceState)
        notifyState()
      },
    }
  })

  useEffect(() => {
    const life = new AbortController()
    const { signal } = life
    function hide() {
      if (document.visibilityState === 'hidden') internal.session.cancel()
    }
    document.addEventListener('visibilitychange', hide, { signal })
    window.addEventListener('pagehide', internal.session.cancel, { signal })
    subscribeNativeConnection(() => {
      if (nativeAppState() === false) internal.session.cancel()
    }, signal)
    return () => {
      life.abort()
      internal.session.cancel()
    }
  }, [internal])

  useEffect(() => () => internal.session.cancel(), [internal, route, connection.serverUrl, connection.bearerToken])

  useEffect(() => {
    internal.setEnabled(enabled)
    if (!enabled) internal.session.cancel()
  }, [internal, enabled])

  return internal.session
}

export function useVoiceSpeakingId(session: VoiceSession): string | null {
  return useSyncExternalStore(session.subscribeSpeakingId, session.getSpeakingId, session.getSpeakingId)
}

export function useVoiceSessionControls(session: VoiceSession) {
  const state = useSyncExternalStore(session.subscribeState, session.getState, session.getState)
  return {
    supported: state.supported,
    get captureGeneration() {
      return session.getCaptureGeneration()
    },
    start: session.start,
    stop: session.stop,
    cancel: session.cancel,
    stopSpeaking: session.stopSpeaking,
    phase: state.phase,
    listening: state.listening,
    error: state.error,
    activeSource: state.activeSource,
    speak: session.speak,
  }
}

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
  const getDraft = useRef(() => latestDraftRef.current).current

  const session = useVoiceSession({
    route,
    connection,
    enabled,
    getDraft,
    setDraft,
  })
  const controls = useVoiceSessionControls(session)
  const speakingId = useVoiceSpeakingId(session)

  return {
    supported: controls.supported,
    get captureGeneration() {
      return session.getCaptureGeneration()
    },
    start: session.start,
    stop: session.stop,
    cancel: session.cancel,
    stopSpeaking: session.stopSpeaking,
    phase: controls.phase,
    listening: controls.listening,
    error: controls.error,
    activeSource: controls.activeSource,
    speakingId,
    speak: session.speak,
  }
}

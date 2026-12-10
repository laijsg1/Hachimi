import { useCallback, useEffect, useRef, useState } from 'react'
import { nativeAppState, subscribeNativeConnection } from '../native/app-lifecycle.ts'

export const WELCOME_IDLE_MS = 30 * 60_000

export type WelcomeReturnState = {
  hydrated: boolean
  activeSeq: number | null
  route: number
}

export type WelcomeReturnSnapshot = {
  connected: boolean
  lastSeq: number
  lastCreatedAtMs: number | undefined
  busy: boolean
  viewingHistory: boolean
  route: number
}

export type WelcomeResumeCheck = {
  awaySince: number | null
  now: number
  lastSeq: number
  lastCreatedAtMs: number | undefined
  busy: boolean
  viewingHistory: boolean
  canAutoReturn: boolean
  nearBottom: boolean
  thresholdMs?: number
}

export function isStaleMessage(createdAtMs: number | undefined, now: number, thresholdMs = WELCOME_IDLE_MS) {
  return createdAtMs !== undefined && Number.isFinite(createdAtMs) && now - createdAtMs >= thresholdMs
}

export function reconcileWelcomeReturn(
  state: WelcomeReturnState,
  input: WelcomeReturnSnapshot,
  now: number,
  thresholdMs = WELCOME_IDLE_MS,
): WelcomeReturnState {
  if (!state.hydrated) {
    if (input.lastSeq > 0) {
      const activeSeq = !input.busy && !input.viewingHistory && isStaleMessage(input.lastCreatedAtMs, now, thresholdMs)
        ? input.lastSeq : null
      return { hydrated: true, activeSeq, route: input.route }
    }
    if (input.connected) return { hydrated: true, activeSeq: null, route: input.route }
    return state.route === input.route ? state : { ...state, route: input.route }
  }
  const dismiss = state.activeSeq !== null && (
    input.lastSeq === 0
    || input.lastSeq > state.activeSeq
    || input.busy
    || input.viewingHistory
    || input.route !== state.route
  )
  if (dismiss) return { hydrated: true, activeSeq: null, route: input.route }
  if (input.route !== state.route) return { ...state, route: input.route }
  return state
}

export function shouldResumeWelcomeReturn({
  awaySince, now, lastSeq, lastCreatedAtMs, busy, viewingHistory, canAutoReturn, nearBottom,
  thresholdMs = WELCOME_IDLE_MS,
}: WelcomeResumeCheck) {
  if (awaySince === null || now - awaySince < thresholdMs) return false
  if (lastSeq <= 0 || busy || viewingHistory || !canAutoReturn || !nearBottom) return false
  return isStaleMessage(lastCreatedAtMs, now, thresholdMs)
}

export function useWelcomeReturn(input: WelcomeReturnSnapshot & { canAutoReturn: boolean | (() => boolean) }) {
  const [state, setState] = useState<WelcomeReturnState>(() => ({
    hydrated: false, activeSeq: null, route: input.route,
  }))
  const next = reconcileWelcomeReturn(state, input, Date.now())
  if (next !== state) setState(next)

  const nearBottomRef = useRef(true)
  const awaySinceRef = useRef<number | null>(null)
  const latestRef = useRef(input)
  latestRef.current = input

  const dismiss = useCallback(() => {
    setState((current) => current.activeSeq === null ? current : { ...current, activeSeq: null })
  }, [])

  const setNearBottom = useCallback((value: boolean) => {
    nearBottomRef.current = value
    if (!value) dismiss()
  }, [dismiss])

  useEffect(() => {
    const life = new AbortController()
    const { signal } = life
    const markAway = () => {
      if (awaySinceRef.current === null) awaySinceRef.current = Date.now()
    }
    const checkReturn = () => {
      const awaySince = awaySinceRef.current
      awaySinceRef.current = null
      const current = latestRef.current
      if (!shouldResumeWelcomeReturn({
        awaySince,
        now: Date.now(),
        lastSeq: current.lastSeq,
        lastCreatedAtMs: current.lastCreatedAtMs,
        busy: current.busy,
        viewingHistory: current.viewingHistory,
        canAutoReturn: typeof current.canAutoReturn === 'function' ? current.canAutoReturn() : current.canAutoReturn,
        nearBottom: nearBottomRef.current,
      })) return
      setState({ hydrated: true, activeSeq: current.lastSeq, route: current.route })
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') markAway()
      else checkReturn()
    }, { signal })
    window.addEventListener('blur', markAway, { signal })
    window.addEventListener('focus', () => {
      if (document.visibilityState === 'visible') checkReturn()
    }, { signal })
    subscribeNativeConnection((reconnect) => {
      if (nativeAppState() === false) markAway()
      else if (reconnect) checkReturn()
    }, signal)
    return () => life.abort()
  }, [])

  return { active: next.activeSeq !== null, setNearBottom, dismiss }
}

import { describe, expect, it } from 'vitest'
import {
  WELCOME_IDLE_MS,
  isStaleMessage,
  reconcileWelcomeReturn,
  shouldResumeWelcomeReturn,
} from '../src/framework/components/use-welcome-return.ts'

describe('welcome return state', () => {
  const now = 10_000_000

  it('activates on cold hydration only when the latest message is at least 30 minutes old and idle', () => {
    const initial = { hydrated: false, activeSeq: null, route: 0 }
    expect(isStaleMessage(now - WELCOME_IDLE_MS, now)).toBe(true)
    expect(isStaleMessage(now - WELCOME_IDLE_MS + 1, now)).toBe(false)
    expect(isStaleMessage(undefined, now)).toBe(false)

    const waiting = reconcileWelcomeReturn(initial, {
      connected: false, lastSeq: 0, lastCreatedAtMs: undefined, busy: false, viewingHistory: false, route: 0,
    }, now)
    expect(waiting).toEqual(initial)

    const activated = reconcileWelcomeReturn(initial, {
      connected: true, lastSeq: 12, lastCreatedAtMs: now - WELCOME_IDLE_MS, busy: false, viewingHistory: false, route: 0,
    }, now)
    expect(activated).toEqual({ hydrated: true, activeSeq: 12, route: 0 })

    const recent = reconcileWelcomeReturn(initial, {
      connected: true, lastSeq: 12, lastCreatedAtMs: now - 15 * 60_000, busy: false, viewingHistory: false, route: 0,
    }, now)
    expect(recent).toEqual({ hydrated: true, activeSeq: null, route: 0 })

    const busy = reconcileWelcomeReturn(initial, {
      connected: true, lastSeq: 12, lastCreatedAtMs: now - 60 * 60_000, busy: true, viewingHistory: false, route: 0,
    }, now)
    expect(busy).toEqual({ hydrated: true, activeSeq: null, route: 0 })

    const emptyConnected = reconcileWelcomeReturn(initial, {
      connected: true, lastSeq: 0, lastCreatedAtMs: undefined, busy: false, viewingHistory: false, route: 0,
    }, now)
    expect(emptyConnected).toEqual({ hydrated: true, activeSeq: null, route: 0 })
  })

  it('keeps welcome return while scrolling history and dismisses on new message, busy state, detached history or route jump', () => {
    const active = { hydrated: true, activeSeq: 12, route: 1 }
    const unchanged = reconcileWelcomeReturn(active, {
      connected: true, lastSeq: 12, lastCreatedAtMs: now - 40 * 60_000, busy: false, viewingHistory: false, route: 1,
    }, now)
    expect(unchanged).toBe(active)

    expect(reconcileWelcomeReturn(active, {
      connected: true, lastSeq: 13, lastCreatedAtMs: now, busy: false, viewingHistory: false, route: 1,
    }, now)).toEqual({ hydrated: true, activeSeq: null, route: 1 })

    expect(reconcileWelcomeReturn(active, {
      connected: true, lastSeq: 12, lastCreatedAtMs: now - 40 * 60_000, busy: true, viewingHistory: false, route: 1,
    }, now)).toEqual({ hydrated: true, activeSeq: null, route: 1 })

    expect(reconcileWelcomeReturn(active, {
      connected: true, lastSeq: 12, lastCreatedAtMs: now - 40 * 60_000, busy: false, viewingHistory: true, route: 1,
    }, now)).toEqual({ hydrated: true, activeSeq: null, route: 1 })

    expect(reconcileWelcomeReturn(active, {
      connected: true, lastSeq: 12, lastCreatedAtMs: now - 40 * 60_000, busy: false, viewingHistory: false, route: 2,
    }, now)).toEqual({ hydrated: true, activeSeq: null, route: 2 })
  })

  it('requires both away duration and message staleness plus idle UI guards on foreground resume', () => {
    const base = {
      awaySince: now - WELCOME_IDLE_MS,
      now,
      lastSeq: 8,
      lastCreatedAtMs: now - WELCOME_IDLE_MS,
      busy: false,
      viewingHistory: false,
      canAutoReturn: true,
      nearBottom: true,
    }
    expect(shouldResumeWelcomeReturn(base)).toBe(true)
    expect(shouldResumeWelcomeReturn({ ...base, awaySince: null })).toBe(false)
    expect(shouldResumeWelcomeReturn({ ...base, awaySince: now - 10 * 60_000 })).toBe(false)
    expect(shouldResumeWelcomeReturn({ ...base, lastCreatedAtMs: now - 5 * 60_000 })).toBe(false)
    expect(shouldResumeWelcomeReturn({ ...base, busy: true })).toBe(false)
    expect(shouldResumeWelcomeReturn({ ...base, viewingHistory: true })).toBe(false)
    expect(shouldResumeWelcomeReturn({ ...base, canAutoReturn: false })).toBe(false)
    expect(shouldResumeWelcomeReturn({ ...base, nearBottom: false })).toBe(false)
    expect(shouldResumeWelcomeReturn({ ...base, lastSeq: 0 })).toBe(false)
  })
})

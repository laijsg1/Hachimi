import { ambientDayMs } from '../db/ambient-backfill.ts'
import type { BackfillState } from '../db/ambient-backfill.ts'
import type { AmbientGrant } from '../db/ambient.ts'
import { hash } from '../services/broker-tools.ts'
import type { IngestWorker } from '../services/ambient-ingest.ts'
import type { ReadWindow } from '../services/ambient-source-types.ts'

const sliceDays = [7, 30, 60, 180, 365]

export function backfillWindow(grant: AmbientGrant, state: BackfillState): ReadWindow {
  const { anchorMs, horizonMs, sliceIndex, mode, token } = state
  if (mode === 'bounded_list') return { after: horizonMs, until: anchorMs, token, historical: true }
  const after = Math.max(horizonMs, anchorMs - (sliceDays[sliceIndex] ?? 365) * ambientDayMs)
  const calendar = grant.scope.startsWith('googlecalendar_')
  const until = sliceIndex === 0 ? anchorMs + (calendar ? 30 * ambientDayMs : 0)
    : Math.max(horizonMs, anchorMs - sliceDays[sliceIndex - 1]! * ambientDayMs)
  return { after, until, token, historical: true }
}

type Page = Awaited<ReturnType<IngestWorker['window']>>

function restartSlice(state: BackfillState) {
  state.token = undefined
  state.visitedTokens = []
  state.tokenRetries++
  if (state.tokenRetries > 2) state.status = 'source_limited'
}

export function failBackfill(state: BackfillState, error: unknown) {
  if (error instanceof Error && error.message === 'ambient_page_token_rejected' && state.token) restartSlice(state)
  else if (error instanceof Error && error.message === 'ambient_source_limited') state.status = 'source_limited'
  else {
    state.errorRetries = (state.errorRetries ?? 0) + 1
    if (state.errorRetries > 2) state.status = 'error'
  }
}

export function advanceBackfill(state: BackfillState, window: ReadWindow, page: Page) {
  state.errorRetries = 0
  if (page.observedFrom !== undefined && page.observedTo !== undefined) {
    state.stats.coveredFromMs = Math.min(state.stats.coveredFromMs ?? page.observedFrom, page.observedFrom)
    state.stats.coveredToMs = Math.max(state.stats.coveredToMs ?? page.observedTo, page.observedTo)
  }
  if (page.limited) state.sourceLimited = true
  if (page.truncated) {
    state.status = 'budget_truncated'
    return
  }
  if (page.next) {
    const fingerprint = hash(page.next)
    if (state.visitedTokens.includes(fingerprint) || page.next === state.token) restartSlice(state)
    else {
      state.token = page.next
      state.visitedTokens = [...state.visitedTokens, fingerprint].slice(-32)
    }
    return
  }
  if (state.sourceLimited) {
    state.status = 'source_limited'
    return
  }
  state.stats.coveredFromMs = Math.min(state.stats.coveredFromMs ?? window.after, window.after)
  state.stats.coveredToMs = Math.max(state.stats.coveredToMs ?? window.until, window.until)
  if (window.after <= state.horizonMs || state.mode === 'bounded_list') state.status = 'completed'
  else {
    state.sliceIndex++
    state.token = undefined
    state.visitedTokens = []
    state.tokenRetries = 0
  }
}

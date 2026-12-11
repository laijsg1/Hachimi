import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import type { AmbientSource } from '../src/db/ambient.ts'
import { ambientDayMs, newBackfill } from '../src/db/ambient-backfill.ts'
import { claimAmbientIngest, ingestLeaseGrant, releaseAmbientIngest, renewAmbientIngest, reserveAmbientIngest } from '../src/db/ambient-lease.ts'
import { ambientClusters, ambientWatches, changeWatch, commitAmbientBackfill, commitAmbientPage } from '../src/db/ambient-watch.ts'
import type { AmbientObject } from '../src/db/ambient-watch.ts'
import { openDatabase } from '../src/db/database.ts'
import { readAmbientRadar } from '../src/db/primary-read.ts'
import { readState } from '../src/db/runtime-state.ts'
import { listMessagesV2 } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { advanceBackfill, backfillWindow, failBackfill } from '../src/proactive/ambient-backfill.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { publishPendingInvites, writeBackfillSummary } from '../src/services/ambient-timeline.ts'

const now = Date.parse('2026-11-28T12:00:00Z')
const original: AmbientSource = {
  connectorKind: 'composio', accountId: 'mail-a', connectedAccountId: 'provider-a', label: 'Custom label',
  scope: 'gmail_inbox_sent_v2', scopeHint: 'Legacy range', tools: { GMAIL_FETCH_EMAILS: 'version:list' },
}
const available: AmbientSource = {
  ...original, scope: 'gmail_inbox_sent_v3', scopeHint: 'Extended Gmail range',
  requiredTools: ['GMAIL_FETCH_EMAILS'], compatScopes: { gmail_inbox_sent_v2: 'Legacy range' },
  tools: { ...original.tools, GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: 'version:detail' },
  narrower: { scope: 'gmail_starred_sent_v1', hint: 'Narrow range' },
}

function observation(id: string, mergeIntoWatchId?: string): AmbientObject {
  return { id, version: 'v1', summary: 'Private theme', mergeIntoWatchId, question: {
    ...planPublicSearch('news', 'Sensor comparison')!, title: 'Sensor evidence ' + id,
    kind: 'unanswered_question', userContextAnchor: 'Private anchor ' + id, approvalStatus: 'approved',
  } }
}

it('keeps the legacy grant, data and generation on discovery, supports explicit expansion, and removes revoked evidence from radar', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  reconcileAmbientSources(db, [original], now)
  const { id } = ambientGrants(db)[0]!
  const first = publishPendingInvites(db, primary, now)
  expect(first).toMatchObject([{ role: 'system', kind: 'system_notice', text: expect.stringContaining('已连接「Gmail」') }])
  expect(first[0]?.text).not.toContain(original.label)
  expect(publishPendingInvites(db, primary, now)).toEqual([])
  expect(changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now, original)).toBe(true)
  const old = getAmbientGrant(db, id)!
  expect(old.backfillState).toBeUndefined()
  commitAmbientPage(db, old, { cursor: '{"after":1}', objects: [observation('original')] }, now + 1)
  const watch = ambientWatches(db, now)[0]!
  expect(reconcileAmbientSources(db, [available], now + 2)).toBe(true)
  expect(reconcileAmbientSources(db, [available], now + 2)).toBe(false)
  expect(getAmbientGrant(db, id)).toMatchObject({ enabled: true, grantGeneration: 2, scope: original.scope, cursor: '{"after":1}',
    upgradeAvailable: { scope: available.scope, scopeHint: available.scopeHint } })
  expect(ambientWatches(db, now)).toEqual([watch])
  expect(db.prepare('SELECT count(*) AS n FROM ambient_spill').get()?.n).toBe(1)
  expect(changeAmbientGrant(db, id, { action: 'upgrade', grantGeneration: 2, includeBackfill: true }, now, available)).toBe(true)
  const expanded = getAmbientGrant(db, id)!
  expect(expanded.backfillState?.status).toBe('running')
  expect(expanded.scope).toBe(available.scope)
  expect(ambientWatches(db, now)).toEqual([watch])
  expect(db.prepare('SELECT grant_generation FROM watch_sources').get()?.grant_generation).toBe(3)
  expect(readAmbientRadar(db, now)).toMatchObject([{ anchor: 'Private anchor original' }])
  expect(changeAmbientGrant(db, id, { action: 'pause', grantGeneration: 3 }, now)).toBe(true)
  expect(readAmbientRadar(db, now)).toEqual([])
  expect(getAmbientGrant(db, id)?.backfillState).toEqual(expanded.backfillState)
  expect(changeAmbientGrant(db, id, { action: 'enable', grantGeneration: 4 }, now)).toBe(true)
  expect(readAmbientRadar(db, now)).toHaveLength(1)
  expect(changeAmbientGrant(db, id, { action: 'revoke', grantGeneration: 5 }, now)).toBe(true)
  expect(readAmbientRadar(db, now)).toEqual([])
  expect(db.prepare('SELECT * FROM watch_sources').all()).toEqual([])
  expect(db.prepare('SELECT * FROM ambient_spill').all()).toEqual([])
  expect(db.prepare("SELECT * FROM delivery_outbox WHERE kind = 'ambient'").all()).toEqual([])
})

it('atomically approves restricted scope, fences parallel ingest and persists hard budgets across connections and restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hachimi-ambient-lease-'))
  const file = join(directory, 'db')
  try {
    {
      using db = openDatabase(file)
      using other = openDatabase(file)
      reconcileAmbientSources(db, [available, { ...available, accountId: 'mail-b' }], now)
      for (const { id } of ambientGrants(db)) {
        expect(changeAmbientGrant(db, id, { action: 'approve_restricted', grantGeneration: 1, includeBackfill: true }, now, available)).toBe(true)
      }
      const [first, second] = ambientGrants(other)
      expect(first).toMatchObject({ scope: available.narrower?.scope, grantGeneration: 2, enabled: true })
      const runId = first!.backfillState!.runId
      expect(changeAmbientGrant(db, first!.id, { action: 'backfill', grantGeneration: 2 }, now + 1)).toBe(true)
      expect(getAmbientGrant(db, first!.id)?.backfillState?.runId).toBe(runId)
      const lease = claimAmbientIngest(db, first!, 'backfill', now)!
      expect(claimAmbientIngest(other, first!, 'live', now)).toBeUndefined()
      expect(claimAmbientIngest(other, second!, 'backfill', now)).toBeUndefined()
      expect(renewAmbientIngest(db, lease, now + 45_000)).toBe(true)
      expect(ingestLeaseGrant(other, lease, now + 90_001)).toBeDefined()
      reserveAmbientIngest(other, lease, now + 45_001, { listCalls: 25, detailCalls: 40, hydrogenBatches: 30, neonItems: 40, inputBytes: 450 * 1024, outputBytes: 120 * 1024 })
      expect(() => reserveAmbientIngest(db, lease, now + 45_001, { listCalls: 1 })).toThrow('ambient_budget_exhausted')
      releaseAmbientIngest(db, lease)
    }
    using restarted = openDatabase(file)
    const access = ambientGrants(restarted).find(({ backfillState }) => backfillState?.budget.listCalls === 25)!
    expect(readState(restarted, 'ambient.budget.daily')).toContain('"listCalls":25')
    const lease = claimAmbientIngest(restarted, access, 'backfill', now + 50_000)!
    expect(() => reserveAmbientIngest(restarted, lease, now + 50_000, { detailCalls: 1 })).toThrow('ambient_budget_exhausted')
    expect(ingestLeaseGrant(restarted, lease, now + 140_000)).toBeUndefined()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('handles empty pagination, token cycles, calendar windows and a single transactional summary', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, now)
  const calendar = { ...available, scope: 'googlecalendar_primary_v3', tools: { GOOGLECALENDAR_EVENTS_LIST: 'version:calendar' } }
  reconcileAmbientSources(db, [calendar], now)
  const [{ id }] = ambientGrants(db) as [ReturnType<typeof ambientGrants>[number]]
  changeAmbientGrant(db, id, { action: 'approve_with_backfill', grantGeneration: 1 }, now, calendar)
  const grant = getAmbientGrant(db, id)!
  const state = grant.backfillState!
  const first = backfillWindow(grant, state)
  expect(first).toMatchObject({ after: now - 7 * ambientDayMs, until: now + 30 * ambientDayMs })
  advanceBackfill(state, first, { objects: [], next: 'page-two' })
  expect(state.token).toBe('page-two')
  advanceBackfill(state, first, { objects: [], next: 'page-three' })
  advanceBackfill(state, first, { objects: [], next: 'page-two' })
  expect(state).toMatchObject({ sliceIndex: 0, tokenRetries: 1, status: 'running' })
  advanceBackfill(state, first, { objects: [], next: 'next-again' })
  failBackfill(state, new Error('ambient_page_token_rejected'))
  expect(state.tokenRetries).toBe(2)
  advanceBackfill(state, first, { objects: [], next: 'expired-token' })
  failBackfill(state, new Error('ambient_page_token_rejected'))
  expect(state.status).toBe('source_limited')
  const lease = claimAmbientIngest(db, grant, 'backfill', now)!
  const summary = (source: typeof grant, progress: typeof state, at: number) => writeBackfillSummary(db, primary, source, progress, at)
  const result = commitAmbientBackfill(db, lease, now, [observation('one')], (progress) => { progress.status = 'budget_truncated' }, summary)
  expect(result?.message?.text).toContain('Sensor evidence one')
  expect(result?.message?.text).toContain('用量上限')
  expect(commitAmbientBackfill(db, lease, now, [], () => undefined, summary)).toBeUndefined()
  expect(listMessagesV2(db, primary, { limit: 15 })).toHaveLength(1)
  expect(db.prepare('SELECT * FROM delivery_outbox').all()).toHaveLength(0)
  expect(getAmbientGrant(db, id)).toMatchObject({ cursor: '{}', backfillState: { summarySent: true } })
})

it('merges only within the grant, retains dismissal mappings and soft-evicts the oldest without breaking foreign keys', () => {
  using db = openDatabase(':memory:')
  reconcileAmbientSources(db, [available, { ...available, accountId: 'other' }], now)
  const [left, right] = ambientGrants(db).map(({ id }) => {
    changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now)
    return getAmbientGrant(db, id)!
  })
  commitAmbientPage(db, left!, { cursor: '{}', objects: [observation('original')] }, now)
  const watch = ambientWatches(db, now)[0]!
  commitAmbientPage(db, right!, { cursor: '{}', objects: [observation('unrelated', watch.id)] }, now)
  expect(ambientWatches(db, now)).toHaveLength(1)
  const leftFresh = getAmbientGrant(db, left!.id)!
  commitAmbientPage(db, leftFresh, { cursor: '{}', objects: [observation('second', watch.id)] }, now + 1)
  expect(db.prepare('SELECT watch_id FROM watch_sources').all()).toEqual([{ watch_id: watch.id }, { watch_id: watch.id }])
  expect(readAmbientRadar(db, now)[0]?.anchor).toContain('Private anchor second')
  expect(changeWatch(db, watch.id, now + 2)).toBe(true)
  const pendingCandidate = (id: string): AmbientObject => ({
    ...observation(id),
    question: { ...observation(id).question!, approvalStatus: 'pending_approval' },
  })
  const pendingItems = Array.from({ length: 6 }, (_, index) => pendingCandidate('pending-' + index))
  commitAmbientPage(db, getAmbientGrant(db, left!.id)!, { cursor: '{}', objects: pendingItems }, now + 3)
  expect(ambientWatches(db, now).filter((w) => w.approvalStatus === 'pending_approval')).toHaveLength(5)
  expect(db.prepare("SELECT status FROM watch_items WHERE source_object_id = 'pending-0'").get()?.status).toBe('dismissed')
  const approvedEvidence = Array.from({ length: 10 }, (_, index) => observation('new-' + index))
  approvedEvidence.push({ ...observation('second'), version: 'later' })
  commitAmbientPage(db, getAmbientGrant(db, left!.id)!, { cursor: '{}', objects: approvedEvidence }, now + 4)
  // Approved watches are capped at 8 per grant without evicting existing approved watches (preserving Router Prompt Cache)
  expect(ambientWatches(db, now).filter((w) => w.approvalStatus === 'approved')).toHaveLength(8)
  expect(db.prepare('SELECT status FROM watch_items WHERE id = ?').get(watch.id)?.status).toBe('dismissed')
  expect(db.prepare("SELECT status FROM watch_items WHERE source_object_id = 'new-0'").get()?.status).toBe('watching')
  expect(db.prepare('SELECT watch_id FROM watch_sources WHERE source_object_id = ?').get('second')?.watch_id).toBe(watch.id)
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})


it('keeps an explicitly narrowed invitation narrow when the current client approves history', () => {
  using db = openDatabase(':memory:')
  reconcileAmbientSources(db, [available], now)
  const { id } = ambientGrants(db)[0]!
  changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now, available)
  expect(changeAmbientGrant(db, id, { action: 'restrict', grantGeneration: 2 }, now, available)).toBe(true)
  expect(getAmbientGrant(db, id)).toMatchObject({ enabled: false, scope: available.narrower?.scope, lastStatus: 'invited' })
  expect(changeAmbientGrant(db, id, { action: 'approve_with_backfill', grantGeneration: 3 }, now, available)).toBe(true)
  expect(getAmbientGrant(db, id)).toMatchObject({ enabled: true, scope: available.narrower?.scope,
    backfillState: { status: 'running', horizonMs: now - 60 * ambientDayMs } })
})

it('retries transient backfill failures twice before marking the run as error and resets on success', () => {
  const state = newBackfill('gmail_inbox_sent_v3', now)
  failBackfill(state, new Error('ambient_model_unavailable'))
  expect(state).toMatchObject({ status: 'running', errorRetries: 1 })
  failBackfill(state, new Error('ambient_model_unavailable'))
  expect(state).toMatchObject({ status: 'running', errorRetries: 2 })
  advanceBackfill(state, backfillWindow({ scope: 'gmail_inbox_sent_v3' } as never, state), { objects: [], next: 'page-2' })
  expect(state).toMatchObject({ status: 'running', errorRetries: 0, token: 'page-2' })
  failBackfill(state, new Error('ambient_model_unavailable'))
  failBackfill(state, new Error('ambient_model_unavailable'))
  failBackfill(state, new Error('ambient_model_unavailable'))
  expect(state).toMatchObject({ status: 'error', errorRetries: 3 })
})

it('returns active unexpired clusters from ambientClusters and merges same-batch objects sharing batchClusterKey', () => {
  using db = openDatabase(':memory:')
  reconcileAmbientSources(db, [available], now)
  const { id } = ambientGrants(db)[0]!
  changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now, available)
  const grant = getAmbientGrant(db, id)!
  const root = { ...observation('batch-a'), batchClusterKey: 'slot:0' }
  const follower = { ...observation('batch-b'), batchClusterKey: 'slot:0' }
  const distinct = observation('batch-c')
  expect(commitAmbientPage(db, grant, { cursor: '{}', objects: [root, follower, distinct] }, now)).toBe(true)
  expect(ambientWatches(db, now)).toHaveLength(2)
  const clusters = ambientClusters(db, grant, now + 1000)
  expect(clusters).toHaveLength(2)
  expect(ambientClusters(db, grant, now + 31 * ambientDayMs)).toEqual([])
  const sources = db.prepare('SELECT source_object_id, watch_id FROM watch_sources ORDER BY source_object_id').all() as { source_object_id: string; watch_id: string }[]
  expect(sources).toHaveLength(3)
  expect(sources[0]!.watch_id).toBe(sources[1]!.watch_id)
  expect(sources[2]!.watch_id).not.toBe(sources[0]!.watch_id)
})

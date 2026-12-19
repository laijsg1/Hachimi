import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import type { AmbientSource } from '../src/db/ambient.ts'
import { ambientDayMs, newBackfill } from '../src/db/ambient-backfill.ts'
import { claimAmbientIngest, ingestLeaseGrant, releaseAmbientIngest, renewAmbientIngest, reserveAmbientIngest } from '../src/db/ambient-lease.ts'
import { ambientClusters, ambientObjectSeen, ambientWatches, changeWatch, commitAmbientBackfill, commitAmbientPage } from '../src/db/ambient-watch.ts'
import type { AmbientObject } from '../src/db/ambient-watch.ts'
import { openDatabase } from '../src/db/database.ts'
import { readAmbientRadar } from '../src/db/primary-read.ts'
import { installRouterAmbientRevision, routerAmbientRevision } from '../src/db/router-ambient.ts'
import { readState } from '../src/db/runtime-state.ts'
import { listMessagesV2 } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { advanceBackfill, backfillWindow, failBackfill } from '../src/proactive/ambient-backfill.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { publishPendingInvites, writeBackfillSummary } from '../src/services/ambient-timeline.ts'
import { checkLatestReopen } from './support/schema.ts'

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
      for (const { id } of ambientGrants(db).filter((g) => g.connectorKind !== 'chat')) {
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
  const [left, right] = ambientGrants(db).filter((g) => g.connectorKind !== 'chat').map(({ id }) => {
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

  // ambientClusters returns >15 active watches (up to 64 by default) including entityId for cross-batch ranking
  const plan = planPublicSearch('topic', 'distributed cache')!
  for (let i = 0; i < 18; i++) {
    db.prepare(`
      INSERT INTO watch_items (id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
        user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
        approval_status, check_interval_ms, next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms)
      VALUES (?, ?, ?, 'v1', ?, 'unanswered_question', ?, ?, ?, ?, ?, ?, ?, 'approved', 1800000, ?, 'watching', ?, ?, ?, ?)
    `).run('extra-cluster-' + i, grant.id, 'extra-doc-' + i, grant.grantGeneration, 'Cluster ' + i, JSON.stringify('Anchor ' + i),
      plan.entityKind, plan.entityId + ' ' + i, plan.queryTemplate, plan.resolvedPublicQuery, plan.publicSearchQuery ?? null,
      now, now + 30 * ambientDayMs, now, now, now - i * 1000)
  }
  const expandedClusters = ambientClusters(db, grant, now + 1000)
  expect(expandedClusters).toHaveLength(20)
  expect(expandedClusters[0]?.entityId).toBeDefined()
})

it('migrates v36 to v39 preserving watches, watch_sources, notices, foreign keys, and router revision triggers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-ambient-v39-'))
  const file = join(dir, 'ambient.sqlite')
  try {
    let grantId = ''
    let w1Id = ''
    {
      using oldDb = openDatabase(file, 36)
      installRouterAmbientRevision(oldDb)
      const primary = initializePrimary(oldDb, now)
      reconcileAmbientSources(oldDb, [available], now)
      grantId = ambientGrants(oldDb)[0]!.id
      changeAmbientGrant(oldDb, grantId, { action: 'approve', grantGeneration: 1 }, now, available)
      const grant = getAmbientGrant(oldDb, grantId)!
      const planA = planPublicSearch('news', 'Sensor comparison')!
      w1Id = 'legacy-watch-1'
      for (const [watchId, docId, title] of [[w1Id, 'doc-a', 'Sensor A'], ['legacy-watch-2', 'doc-b', 'Sensor B']] as const) {
        oldDb.prepare(`
          INSERT INTO watch_items (id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
            user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
            approval_status, check_interval_ms, next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms)
          VALUES (?, ?, ?, 'v1', ?, 'unanswered_question', ?, ?, ?, ?, ?, ?, ?, 'approved', 1800000, ?, 'watching', ?, ?, ?, ?)
        `).run(watchId, grantId, docId, grant.grantGeneration, title, JSON.stringify('Anchor ' + docId), planA.entityKind, planA.entityId,
          planA.queryTemplate, planA.resolvedPublicQuery, planA.publicSearchQuery ?? null, now, now + 30 * ambientDayMs, now, now, now)
        oldDb.prepare(`
          INSERT INTO watch_sources (source_grant_id, source_object_id, watch_id, source_object_version, grant_generation, updated_at_ms)
          VALUES (?, ?, ?, 'v1', ?, ?)
        `).run(grantId, docId, watchId, grant.grantGeneration, now)
      }
      oldDb.prepare("INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES ('notice-legacy', ?, 1, 'assistant', 'legacy insight', ?)")
        .run(primary, now)
      oldDb.prepare("INSERT INTO ambient_notices VALUES ('notice-legacy', ?, ?, 'fp-1')").run(w1Id, grant.grantGeneration)
    }

    checkLatestReopen(file, (db) => {
      expect(ambientWatches(db, now)).toHaveLength(2)
      expect(db.prepare('SELECT count(*) AS n FROM watch_sources').get()?.n).toBe(2)
      expect(db.prepare('SELECT watch_id FROM ambient_notices WHERE message_id = ?').get('notice-legacy')).toEqual({ watch_id: w1Id })
      expect(() => db.prepare('DELETE FROM watch_items WHERE id = ?').run(w1Id)).toThrow(/FOREIGN KEY/u)
    })

    using upgraded = openDatabase(file)
    installRouterAmbientRevision(upgraded)
    const revBefore = routerAmbientRevision(upgraded)
    const freshGrant = getAmbientGrant(upgraded, grantId)!
    const alpha: AmbientObject = {
      id: 'multi-doc', version: 'v1', summary: 'Theme Alpha', batchClusterKey: 'batch:0:slot:0:w:0',
      question: {
        ...planPublicSearch('topic', 'distributed lock lease')!, title: 'Distributed lock lease',
        kind: 'unanswered_question', userContextAnchor: 'Comparing lease renewal safety', approvalStatus: 'approved',
      },
    }
    const beta: AmbientObject = {
      id: 'multi-doc', version: 'v1', summary: 'Theme Beta',
      question: {
        ...planPublicSearch('paper', 'kv cache eviction')!, title: 'KV cache eviction',
        kind: 'unanswered_question', userContextAnchor: 'Tracking memory compression papers', approvalStatus: 'approved',
      },
    }
    expect(commitAmbientPage(upgraded, freshGrant, { cursor: '{"after":2}', objects: [alpha, beta] }, now + 10)).toBe(true)
    expect(ambientWatches(upgraded, now + 10)).toHaveLength(4)
    expect(routerAmbientRevision(upgraded)).toBeGreaterThan(revBefore)
    expect(upgraded.prepare('SELECT watch_id FROM watch_sources WHERE source_object_id = ?').all('multi-doc')).toHaveLength(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('supports multiple watches per document, composite watch_sources clustering, enriched clusters, and partial vs full dismissal', () => {
  using db = openDatabase(':memory:')
  reconcileAmbientSources(db, [available, { ...available, accountId: 'other-account' }], now)
  const [grantA, grantB] = ambientGrants(db).map(({ id }) => {
    changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now, available)
    return getAmbientGrant(db, id)!
  })

  const makeObj = (id: string, version: string, entityKind: 'topic' | 'repo', query: string, title: string, extra?: Partial<AmbientObject>): AmbientObject => ({
    id, version, summary: title,
    question: {
      ...planPublicSearch(entityKind, query)!, title,
      kind: 'unanswered_question', userContextAnchor: 'Anchor for ' + title + ' @ ' + id, approvalStatus: 'approved',
    },
    ...extra,
  })

  const objects: AmbientObject[] = [
    makeObj('doc-multi', 'v1', 'topic', 'sqlite wal checkpoint', 'SQLite WAL tuning', { batchClusterKey: 'batch:0:slot:0:w:0' }),
    makeObj('doc-follow', 'v1', 'topic', 'sqlite wal checkpoint', 'SQLite WAL tuning', { batchClusterKey: 'batch:0:slot:0:w:0' }),
    makeObj('doc-multi', 'v1', 'repo', 'example-org/runtime-kit', 'Runtime kit releases'),
  ]
  expect(commitAmbientPage(db, grantA!, { cursor: '{"after":1}', objects }, now)).toBe(true)

  const watches = ambientWatches(db, now)
  expect(watches).toHaveLength(2)
  const walWatch = watches.find((w) => w.title === 'SQLite WAL tuning')!
  const repoWatch = watches.find((w) => w.title === 'Runtime kit releases')!
  expect(walWatch).toBeDefined()
  expect(repoWatch).toBeDefined()

  const mappings = db.prepare('SELECT source_object_id, watch_id FROM watch_sources ORDER BY source_object_id, watch_id').all() as { source_object_id: string; watch_id: string }[]
  expect(mappings).toHaveLength(3)
  expect(mappings.filter((m) => m.watch_id === walWatch.id).map((m) => m.source_object_id)).toEqual(['doc-follow', 'doc-multi'])
  expect(mappings.filter((m) => m.watch_id === repoWatch.id).map((m) => m.source_object_id)).toEqual(['doc-multi'])

  const clusters = ambientClusters(db, grantA!, now + 100)
  expect(clusters).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: walWatch.id, entityKind: 'topic', publicSearchQuery: 'sqlite wal checkpoint' }),
    expect.objectContaining({ id: repoWatch.id, entityKind: 'repo', publicSearchQuery: 'example-org/runtime-kit' }),
  ]))

  expect(ambientObjectSeen(db, grantA!, 'doc-multi', 'v1')).toBe(true)
  expect(ambientObjectSeen(db, grantA!, 'doc-multi', 'v2')).toBe(false)

  // Dismissing one of two watches from doc-multi must NOT suppress v2 updates for the still-active watch
  expect(changeWatch(db, walWatch.id, now + 200)).toBe(true)
  expect(ambientObjectSeen(db, grantA!, 'doc-multi', 'v2')).toBe(false)

  const freshA = getAmbientGrant(db, grantA!.id)!
  expect(commitAmbientPage(db, freshA, {
    cursor: '{"after":2}',
    objects: [makeObj('doc-multi', 'v2', 'repo', 'example-org/runtime-kit', 'Runtime kit releases', { mergeIntoWatchId: repoWatch.id })],
  }, now + 300)).toBe(true)
  expect(readAmbientRadar(db, now + 300).find((w) => w.title === 'Runtime kit releases')?.anchor).toContain('Anchor for Runtime kit releases @ doc-multi')
  expect(ambientObjectSeen(db, freshA, 'doc-multi', 'v2')).toBe(true)

  // Cross-grant isolation: grantB cannot merge into grantA's watch
  expect(commitAmbientPage(db, grantB!, {
    cursor: '{"after":1}',
    objects: [makeObj('other-doc', 'v1', 'repo', 'example-org/runtime-kit', 'Cross grant attempt', { mergeIntoWatchId: repoWatch.id })],
  }, now + 350)).toBe(true)
  expect(db.prepare('SELECT count(*) AS n FROM watch_sources WHERE source_grant_id = ?').get(grantB!.id)?.n).toBe(0)

  // Once ALL mapped watches for doc-multi are dismissed, newer versions are suppressed
  expect(changeWatch(db, repoWatch.id, now + 400)).toBe(true)
  expect(ambientObjectSeen(db, getAmbientGrant(db, grantA!.id)!, 'doc-multi', 'v3')).toBe(true)
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('reconciles repeated edits of a multi-watch document without duplicating watches or resurrecting dismissed sub-topics (B2)', () => {
  using db = openDatabase(':memory:')
  reconcileAmbientSources(db, [available], now)
  const { id } = ambientGrants(db)[0]!
  changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now, available)

  const makeObj = (version: string, entityKind: 'topic' | 'repo' | 'paper', query: string, title: string, anchor: string): AmbientObject => ({
    id: 'doc-journal', version, summary: title,
    question: {
      ...planPublicSearch(entityKind, query)!, title,
      kind: 'unanswered_question', userContextAnchor: anchor, approvalStatus: 'approved',
    },
  })

  // Edit v1: creates 2 watches from the same multi-section document
  expect(commitAmbientPage(db, getAmbientGrant(db, id)!, {
    cursor: '{"after":1}',
    objects: [
      makeObj('v1', 'topic', 'sqlite wal checkpoint', 'SQLite WAL tuning', 'Initial WAL note'),
      makeObj('v1', 'repo', 'example-org/runtime-kit', 'Runtime kit releases', 'Tracking v2 runtime release'),
    ],
  }, now)).toBe(true)
  const initialWatches = ambientWatches(db, now)
  expect(initialWatches).toHaveLength(2)
  const walId = initialWatches.find((w) => w.entityKind === 'topic')!.id
  const repoId = initialWatches.find((w) => w.entityKind === 'repo')!.id

  // Edit v2 (NO mergeIntoWatchId): updates both in place (including slightly rephrased query) and adds 1 genuinely new 3rd section
  expect(commitAmbientPage(db, getAmbientGrant(db, id)!, {
    cursor: '{"after":2}',
    objects: [
      makeObj('v2', 'topic', 'sqlite wal checkpoint tuning', 'SQLite WAL tuning', 'Follow-up WAL benchmark'),
      makeObj('v2', 'repo', 'example-org/runtime-kit', 'Runtime kit releases', 'Runtime v2 RC arrived'),
      makeObj('v2', 'paper', 'kv cache eviction', 'KV cache eviction', 'New memory compression paper'),
    ],
  }, now + 10)).toBe(true)
  const afterV2 = ambientWatches(db, now + 10)
  expect(afterV2).toHaveLength(3)
  expect(afterV2.map((w) => w.id)).toEqual(expect.arrayContaining([walId, repoId]))
  expect(readAmbientRadar(db, now + 10).find((w) => w.title === 'SQLite WAL tuning')?.anchor).toContain('Follow-up WAL benchmark')
  expect(db.prepare('SELECT count(*) AS n FROM watch_sources WHERE source_object_id = ?').get('doc-journal')?.n).toBe(3)

  // Edit v3 (NO mergeIntoWatchId): re-emitting all 3 must create 0 duplicates
  expect(commitAmbientPage(db, getAmbientGrant(db, id)!, {
    cursor: '{"after":3}',
    objects: [
      makeObj('v3', 'topic', 'sqlite wal checkpoint', 'SQLite WAL tuning', 'WAL v3 note'),
      makeObj('v3', 'repo', 'example-org/runtime-kit', 'Runtime kit releases', 'Runtime v3 note'),
      makeObj('v3', 'paper', 'kv cache eviction', 'KV cache eviction', 'KV v3 note'),
    ],
  }, now + 20)).toBe(true)
  expect(ambientWatches(db, now + 20)).toHaveLength(3)

  // Dismiss 1 sub-topic (walId), then edit v4: dismissed sub-topic must NOT be resurrected while others update in place
  expect(changeWatch(db, walId, now + 25)).toBe(true)
  expect(commitAmbientPage(db, getAmbientGrant(db, id)!, {
    cursor: '{"after":4}',
    objects: [
      makeObj('v4', 'topic', 'sqlite wal checkpoint', 'SQLite WAL tuning', 'Should stay dismissed'),
      makeObj('v4', 'repo', 'example-org/runtime-kit', 'Runtime kit releases', 'Runtime v4 note'),
    ],
  }, now + 30)).toBe(true)
  const afterV4 = ambientWatches(db, now + 30)
  expect(afterV4).toHaveLength(2)
  expect(afterV4.some((w) => w.entityKind === 'topic')).toBe(false)
  expect(readAmbientRadar(db, now + 30).find((w) => w.title === 'Runtime kit releases')?.anchor).toContain('Runtime v4 note')
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

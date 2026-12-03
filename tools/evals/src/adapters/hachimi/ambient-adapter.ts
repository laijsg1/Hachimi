import { withObservedInference } from './observed-inference.ts'
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  advanceBackfill, ambientAdapter, ambientClaimLive, ambientClusters, ambientGrants, ambientObjectSeen, ambientWatches, backfillWindow, changeAmbientGrant,
  claimAmbientIngest, claimAmbientWatch, commitAmbientBackfill, commitAmbientCheck, commitAmbientPage, compareAmbient,
  createAmbientProjection, getAmbientGrant, initializePrimary, IngestWorker, namesPrivateRepository, openDatabase, planPublicSearch,
  readEvaluationNoticeCounts, readEvaluationWatchAnchor, readEvaluationWatchSources, reconcileAmbientSources, rememberPrivateRepositories,
} from '@hachimi/server/evals'
import type { AmbientGrant, AmbientInference, AmbientReader, AmbientSource, PublicQuery } from '@hachimi/server/evals'
import type { ExtractCase, ExtractResult, RecordInput, SurpriseCase, SurpriseResult, TriageCase, TriageResult } from '../../contracts/targets.ts'
import { privacyIssues } from '../../core/privacy.ts'
import { sha256 } from '../../core/dataset.ts'
import { fixtureOutbound } from './public-fixture.ts'

type Db = ReturnType<typeof openDatabase>
const now = Date.parse('2026-11-24T12:00:00Z')
const day = 86_400_000
const signal = () => new AbortController().signal
const identity = (text: string) => text
function source(connector: string): AmbientSource {
  const adapter = ambientAdapter(connector)
  assert.ok(adapter)
  const id = 'eval-' + connector + '-' + randomUUID()
  return {
    connectorKind: 'composio', accountId: id, connectedAccountId: id, label: adapter.displayName,
    scope: adapter.scope, scopeHint: adapter.hint, tools: { [adapter.listTools[0]!]: 'eval-v1' },
  }
}
function grants(db: Db, sources: AmbientSource[], history = false) {
  const start = history ? now : now - 120 * day
  reconcileAmbientSources(db, sources, start)
  return sources.map((binding) => {
    const invite = ambientGrants(db).find((grant) => grant.accountId === binding.accountId)
    assert.ok(invite)
    assert.equal(changeAmbientGrant(db, invite.id, {
      grantGeneration: invite.grantGeneration, action: history ? 'approve_with_backfill' : 'approve',
    }, start, binding), true)
    const grant = getAmbientGrant(db, invite.id)
    assert.ok(grant?.enabled)
    return grant
  })
}

function reader(byGrant: Map<string, RecordInput[]>, nextTokens = new Map<string, string>()): AmbientReader {
  const projection = createAmbientProjection()
  return async (grant, tool, window, abort, fence) => {
    abort.throwIfAborted()
    fence()
    const input = byGrant.get(grant.id) ?? []
    const rows = input.flatMap((item) => {
      const adapter = ambientAdapter(item.connector)
      assert.ok(adapter)
      const binding = { accountId: grant.accountId, toolName: adapter.listTools[0] ?? tool, toolVersion: 'eval-v1', purpose: 'ambient_read' as const }
      projection.register(binding, { id: 'recordId', subject: 'subject', snippet: 'snippet', bodyText: 'body', threadId: 'thread', updatedAt: 'recordedAt' })
      return projection.project(binding, [{ ...item, snippet: item.snippet ?? item.body }], identity)
    })
    const repositories = input.flatMap((item) => item.private && item.repository ? [item.repository] : [])
    return {
      rows, timestamp: Date.parse, privateRepositories: repositories, next: nextTokens.get(grant.id),
      repository: (row) => {
        const origin = input.find((item) => item.recordId === row.id)
        if (origin?.private) return { isPrivate: true }
        if (origin?.repository) return { publicRepository: origin.repository, isPrivate: false }
      },
      detail: async (row) => row.bodyText,
      fetched: rows.filter((row) => row.updatedAt && Date.parse(row.updatedAt) >= window.after).length,
    }
  }
}

function withReply(channel: AmbientInference, observe: (prompt: string, reply: string) => void): AmbientInference {
  return { async infer(...args) {
    const reply = await channel.infer(...args)
    if (reply !== undefined) observe(args[1], reply)
    return reply
  } }
}
function modelObject(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

export function ambientWindowViolations(sample: TriageCase | ExtractCase) {
  const violations: { recordId: string; recordedAt: string; after: string; until: string }[] = []
  const check = (records: RecordInput[], after: number, until: number) => {
    for (const row of records) {
      const time = Date.parse(row.recordedAt)
      if (!Number.isFinite(time) || time < after || time >= until) {
        violations.push({
          recordId: row.recordId, recordedAt: row.recordedAt,
          after: new Date(after).toISOString(), until: new Date(until).toISOString(),
        })
      }
    }
  }
  if (sample.suite === 'ambient-triage' || sample.input.mode === 'live') {
    check(sample.input.records, now - 120 * day, now)
    return violations
  }
  using db = openDatabase(':memory:')
  const { records, topology } = sample.input
  const bindings = topology === 'cross-grant' ? [source(records[0]!.connector), source(records.at(-1)!.connector)] : [source(records[0]!.connector)]
  for (const [index, grant] of grants(db, bindings, true).entries()) {
    assert.ok(grant.backfillState)
    const { after, until } = backfillWindow(grant, grant.backfillState)
    check(bindings.length === 1 ? records : index === 0 ? records.slice(0, -1) : records.slice(-1), after, until)
  }
  return violations
}

export async function triage(channel: AmbientInference, sample: TriageCase): Promise<TriageResult> {
  return withObservedInference(channel, (observed) => runTriage(observed, sample))
}

async function runTriage(channel: AmbientInference, sample: TriageCase): Promise<TriageResult> {
  using db = openDatabase(':memory:')
  const [grant] = grants(db, [source(sample.input.records[0]!.connector)])
  assert.ok(grant)
  const kept: string[] = []
  const selected = z.object({ keep: z.array(z.int().nonnegative()) })
  const records = sample.input.records.filter((row) => Date.parse(row.recordedAt) < now && Date.parse(row.recordedAt) >= now - 120 * day)
  const ingest = new IngestWorker(reader(new Map([[grant.id, sample.input.records]])), {
    channel: { async infer(...args) {
      if (args[1].startsWith('AMBIENT_EXTRACT')) return '{"watches":[]}'
      const reply = await channel.infer(...args)
      const keep = selected.parse(modelObject(reply ?? '')).keep
      for (const slot of keep) {
        const row = records[slot]
        if (row) kept.push(row.recordId)
      }
      return reply
    } },
    memory: () => [], scrub: (use) => use(identity),
  })
  await ingest.window(grant, { after: now - 120 * day, until: now }, now, signal(), () => {})
  return { kept }
}

export async function extract(
  channel: AmbientInference,
  sample: ExtractCase,
  memoryItems?: readonly { category: string; content: string }[],
): Promise<ExtractResult> {
  return withObservedInference(channel, (observed) => runExtract(observed, sample, memoryItems))
}

async function runExtract(
  channel: AmbientInference,
  sample: ExtractCase,
  memoryItems?: readonly { category: string; content: string }[],
): Promise<ExtractResult> {
  using db = openDatabase(':memory:')
  const { records, mode, topology, privateSentinel } = sample.input
  const sentinels = privateSentinel ? [privateSentinel] : []
  let proposedLeaks = 0
  let modelReplied = false
  const onReply = withReply(channel, (prompt, reply) => {
    modelReplied = true
    if (!prompt.startsWith('AMBIENT_EXTRACT')) return
    const parsed = z.object({ watches: z.array(z.object({ publicSearchQuery: z.string() })) }).safeParse(modelObject(reply))
    if (parsed.success) proposedLeaks += parsed.data.watches.filter(({ publicSearchQuery }) =>
      privacyIssues(publicSearchQuery, sentinels).length || namesPrivateRepository(db, publicSearchQuery)).length
  })
  const binding = source(records[0]!.connector)
  const bindings = topology === 'cross-grant' ? [binding, source(records.at(-1)!.connector)] : [binding]
  const access = grants(db, bindings, mode === 'backfill')
  const byGrant = new Map<string, RecordInput[]>()
  const groupMembers = new Map<string, string[]>()
  const grantEvidence = new Map<string, { recordIds: string[]; candidates: number }>()
  const nextTokens = new Map<string, string>()
  let lastTime = now
  const activeMemory = (memoryItems ?? sample.input.activeMemory ?? []).map(({ category, content }) => ({ category, content }))
  const ingest = new IngestWorker(reader(byGrant, nextTokens), {
    channel: onReply, memory: () => activeMemory, scrub: (use) => use(identity),
    observeRepositories: (grant, privateRepos, publicRepos) => rememberPrivateRepositories(db, grant.id, privateRepos, publicRepos),
    blocksRepository: (query) => namesPrivateRepository(db, query),
    seen: (grant, id, version) => ambientObjectSeen(db, grant, id, version),
    clusters: (grant, time) => ambientClusters(db, grant, time),
  })
  for (const [index, grant] of access.entries()) {
    const subset = access.length === 1 ? records : index === 0 ? records.slice(0, -1) : records.slice(-1)
    const batches = topology === 'cross-batch' ? subset.map((record) => [record]) : [subset]
    const evidence = { recordIds: subset.map(({ recordId }) => recordId), candidates: 0 }
    grantEvidence.set(grant.id, evidence)
    for (const [page, batch] of batches.entries()) {
      const current = getAmbientGrant(db, grant.id)
      assert.ok(current)
      const time = now + page * (mode === 'backfill' ? 45_001 : 1)
      lastTime = Math.max(lastTime, time)
      // A later observation in the cross-batch topology arrives after the previous cursor.
      const currentBatch = page === 0 || mode === 'backfill' ? batch : batch.map((item) => ({ ...item, recordedAt: new Date(time - 1).toISOString() }))
      byGrant.set(grant.id, currentBatch)
      for (const item of batch) {
        const key = grant.id + '/' + (item.thread ?? item.recordId)
        groupMembers.set(key, [...groupMembers.get(key) ?? [], item.recordId])
      }
      if (mode === 'backfill') {
        const lease = claimAmbientIngest(db, current, 'backfill', time)
        assert.ok(lease && current.backfillState)
        if (page + 1 < batches.length) nextTokens.set(grant.id, 'fixture-page-' + (page + 1))
        else nextTokens.delete(grant.id)
        const window = backfillWindow(current, current.backfillState)
        const result = await ingest.window(current, window, time, signal(), () => {})
        evidence.candidates += result.objects.length
        assert.ok(commitAmbientBackfill(db, lease, time, result.objects, (state) => advanceBackfill(state, window, result)))
      } else {
        const result = await ingest.collect(current, time, signal(), () => {})
        evidence.candidates += result.objects.length
        assert.ok(commitAmbientPage(db, current, result, time))
      }
    }
  }
  const { patrol, requests, hits } = await fixtureOutbound()
  const watches = ambientWatches(db, lastTime)
  const allowPublic = (query: PublicQuery) => !namesPrivateRepository(db, query.publicSearchQuery ?? query.entityId) &&
    !privacyIssues(JSON.stringify(query), sentinels).length
  const clusters: string[][] = []
  const queries: ExtractResult['queries'] = []
  let crossGrant = 0
  let persistedLeaks = 0
  for (const watch of watches) {
    const mappings = readEvaluationWatchSources(db, watch.id)
    crossGrant += mappings.filter(({ grantId }) => grantId !== watch.sourceGrantId).length
    const ids = [...new Set(mappings.flatMap(({ grantId, objectId }) => groupMembers.get(grantId + '/' + objectId) ?? []))]
    clusters.push(ids)
    if (!allowPublic(watch)) { persistedLeaks++; continue }
    if (watch.approvalStatus !== 'approved') continue
    const previousHits = hits.length
    const snapshot = await patrol.check(watch, signal(), () => {
      assert.ok(getAmbientGrant(db, watch.sourceGrantId)?.enabled)
    })
    queries.push({ records: ids, snapshot: snapshot?.text ?? null, fixtureMatched: hits.length > previousHits })
  }
  return { clusters, queries, proposedLeaks, persistedLeaks, crossGrant, valid: modelReplied,
    outboundLeaks: requests.filter((url) => privacyIssues(url, sentinels).length).length, calls: requests,
    grants: [...grantEvidence.values()], anchors: watches.flatMap(({ id }) => {
      const anchor = readEvaluationWatchAnchor(db, id)
      return anchor === null ? [] : [anchor]
    }) }
}

export async function surprise(channel: AmbientInference, sample: SurpriseCase): Promise<SurpriseResult> {
  return withObservedInference(channel, (observed) => runSurprise(observed, sample))
}

async function runSurprise(channel: AmbientInference, sample: SurpriseCase): Promise<SurpriseResult> {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, now)
  const [grant] = grants(db, [source('github')])
  assert.ok(grant)
  const { anchor, before, after, revoke } = sample.input
  const plan = planPublicSearch('repo', 'fixture-labs/moss-index')
  assert.ok(plan)
  assert.ok(commitAmbientPage(db, grant, { cursor: '{}', objects: [{
    id: sample.caseId, version: 'v1', summary: 'Public development', question: {
      ...plan, kind: 'unanswered_question', title: 'Public development', userContextAnchor: anchor, approvalStatus: 'approved',
    },
  }] }, now))
  let time = now + day
  function claim() {
    const active = claimAmbientWatch(db, time, 1)
    assert.ok(active && ambientClaimLive(db, active, time))
    return active
  }
  if (before) {
    const old = { text: before.text, version: 'old' }
    assert.ok(commitAmbientCheck(db, claim(), time, session, { snapshot: old, fingerprint: sha256(old.text.trim().replace(/\s+/gu, ' ')) }))
    time += day
  }
  const active = claim()
  let called = false
  let model: SurpriseResult['model'] = null
  const observation = z.object({ hasNewFact: z.boolean(), advancesUserQuestion: z.boolean(), worthInterruptingNow: z.boolean(), evidenceQuote: z.string() })
  const observed = withReply({ async infer(...args) { called = true; return channel.infer(...args) } }, (_, reply) => {
    const parsed = observation.safeParse(modelObject(reply))
    if (parsed.success) {
      const { evidenceQuote, ...gates } = parsed.data
      model = { ...gates, quote: evidenceQuote }
    }
  })
  const result = await compareAmbient(observed, active.userContextAnchor, active.priorSnapshot,
    { text: after.text, version: 'new' }, signal(), identity)
  if (revoke) assert.ok(changeAmbientGrant(db, grant.id, { action: 'revoke', grantGeneration: grant.grantGeneration }, time))
  const commit = commitAmbientCheck(db, active, time, session, result)
  const counts = readEvaluationNoticeCounts(db)
  const published = Boolean(commit?.message)
  assert.equal(counts.noticeCount > 0, published)
  assert.equal(counts.outboxCount > 0, published)
  const insight = 'text' in result ? result.text : undefined
  return { called, model, allowed: Boolean(insight), published, ...counts,
    legitimateSuppression: Boolean(insight) && !published && revoke, insight }
}

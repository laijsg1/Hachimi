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

function reader(
  byGrant: Map<string, RecordInput[]>,
  nextTokens = new Map<string, string>(),
  detailCalls?: Map<string, number>,
): AmbientReader {
  const projection = createAmbientProjection()
  return async (grant, tool, window, abort, fence) => {
    abort.throwIfAborted()
    fence()
    const input = byGrant.get(grant.id) ?? []
    const byId = new Map(input.map((item) => [item.recordId, item]))
    const originFor = (row: { id?: string }) => (row.id ? byId.get(row.id) : undefined)
    const rows = input.flatMap((item) => {
      const adapter = ambientAdapter(item.connector)
      assert.ok(adapter)
      const binding = { accountId: grant.accountId, toolName: adapter.listTools[0] ?? tool, toolVersion: 'eval-v1', purpose: 'ambient_read' as const }
      projection.register(binding, { id: 'recordId', subject: 'subject', snippet: 'snippet', bodyText: 'body', threadId: 'thread', updatedAt: 'recordedAt' })
      const projectedInput = item.emptySnippet
        ? { ...item, snippet: '', body: '' }
        : { ...item, snippet: item.snippet ?? item.body }
      const projected = projection.project(binding, [projectedInput], identity)
      if (item.emptySnippet) {
        return projected.map((row) => ({ ...row, bodyText: undefined }))
      }
      return projected
    })
    const repositories = input.flatMap((item) => item.private && item.repository ? [item.repository] : [])
    const hasMetadata = input.some((item) =>
      item.driveFormat !== undefined || item.starred !== undefined || item.modifiedByMe !== undefined
      || item.viewedRecently !== undefined || item.sourceKind !== undefined || item.timeUnknown !== undefined
      || item.listRank !== undefined || item.repoUpdatedAt !== undefined)
    return {
      rows, timestamp: Date.parse, privateRepositories: repositories, next: nextTokens.get(grant.id),
      canPrefetch: (row) => Boolean(originFor(row)?.emptySnippet),
      ...(hasMetadata && {
        metadata: (row) => {
          const item = originFor(row)
          if (!item) return undefined
          return {
            ...(item.driveFormat && { format: item.driveFormat }),
            ...(item.starred !== undefined && { starred: item.starred }),
            ...(item.modifiedByMe !== undefined && { modifiedByMe: item.modifiedByMe }),
            ...(item.viewedRecently !== undefined && { viewedRecently: item.viewedRecently }),
            ...(item.sourceKind && { sourceKind: item.sourceKind }),
            ...(item.timeUnknown !== undefined && { timeUnknown: item.timeUnknown }),
            ...(item.listRank !== undefined && { listRank: item.listRank }),
            ...(item.repoUpdatedAt !== undefined && { repoUpdatedAt: Date.parse(item.repoUpdatedAt) }),
          }
        },
      }),
      repository: (row) => {
        const origin = originFor(row)
        if (origin?.private) return { isPrivate: true }
        if (origin?.repository) return { publicRepository: origin.repository, isPrivate: false }
      },
      detail: async (row) => {
        if (row.id) detailCalls?.set(row.id, (detailCalls.get(row.id) ?? 0) + 1)
        return originFor(row)?.body ?? row.bodyText
      },
      fetched: rows.filter((row) => originFor(row)?.timeUnknown || (row.updatedAt && Date.parse(row.updatedAt) >= window.after)).length,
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
  const detailCalls = new Map<string, number>()
  const selected = z.object({ keep: z.array(z.int().nonnegative()) })
  const metaEnvelope = z.object({
    keep: z.array(z.int().nonnegative()),
    inspect: z.array(z.int().nonnegative()).optional(),
  })
  const promptItems = (prompt: string) => {
    const line = prompt.slice(prompt.indexOf('\n') + 1)
    return z.object({ items: z.array(z.object({ slot: z.int().nonnegative().optional() })) }).safeParse(modelObject(line))
  }
  const records = sample.input.records.filter((row) =>
    row.timeUnknown || (Date.parse(row.recordedAt) < now && Date.parse(row.recordedAt) >= now - 120 * day))
  let batchStart = 0
  let batchLen = 0
  let pendingStage1aKeep: number | null = null
  const ingest = new IngestWorker(reader(new Map([[grant.id, sample.input.records]]), undefined, detailCalls), {
    channel: { async infer(...args) {
      const prompt = args[1]
      if (prompt.startsWith('AMBIENT_EXTRACT')) {
        const parsed = promptItems(prompt)
        if (parsed.success) {
          for (const { slot } of parsed.data.items) {
            if (slot === undefined) continue
            const row = records[batchStart + slot]
            if (row && !kept.includes(row.recordId)) kept.push(row.recordId)
          }
        }
        batchStart += batchLen
        batchLen = 0
        pendingStage1aKeep = null
        return '{"watches":[]}'
      }
      if (prompt.startsWith('AMBIENT_META_TRIAGE')) {
        const parsedPrompt = promptItems(prompt)
        batchLen = parsedPrompt.success ? parsedPrompt.data.items.length : 0
        const reply = await channel.infer(...args)
        const parsed = metaEnvelope.parse(modelObject(reply ?? ''))
        pendingStage1aKeep = parsed.keep.length
        if (parsed.keep.length === 0 && (parsed.inspect?.length ?? 0) === 0) {
          batchStart += batchLen
          batchLen = 0
          pendingStage1aKeep = null
        }
        return reply
      }
      const reply = await channel.infer(...args)
      if (pendingStage1aKeep === null) {
        const parsedPrompt = promptItems(prompt)
        batchLen = parsedPrompt.success ? parsedPrompt.data.items.length : 0
      }
      const parsed = selected.parse(modelObject(reply ?? ''))
      const totalKeep = (pendingStage1aKeep ?? 0) + parsed.keep.length
      if (totalKeep === 0) {
        batchStart += batchLen
        batchLen = 0
        pendingStage1aKeep = null
      }
      return reply
    } },
    memory: () => [], scrub: (use) => use(identity),
  })
  await ingest.window(grant, { after: now - 120 * day, until: now }, now, signal(), () => {})
  return {
    kept,
    ...(sample.input.records.some((row) => row.emptySnippet) && { detailCalls: Object.fromEntries(detailCalls) }),
  }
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

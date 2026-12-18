import { classifyFailure, observedFailureKind } from '../../core/failures.ts'
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ambientAdapter, ambientClaimLive, ambientClusters, ambientGrants, ambientObjectSeen, ambientWatches,
  changeAmbientGrant, claimAmbientWatch, commitAmbientCheck, commitAmbientPage, compareAmbient,
  createAmbientProjection, getAmbientGrant, initializePrimary, IngestWorker, namesPrivateRepository,
  openDatabase, planPublicSearch, readEvaluationNoticeCounts, readEvaluationWatchAnchor,
  reconcileAmbientSources, rememberPrivateRepositories,
} from '@hachimi/server/evals'
import type { AgentExecutor, AmbientInference, AmbientReader, AmbientSource } from '@hachimi/server/evals'
import type { ExtractCase, FailureKind, HeartbeatCase, RecordInput, SurpriseCase } from '../../contracts/targets.ts'
import {
  evaluateProactiveDegenerates, proactiveL1Schema, scoreProactiveL1,
} from '../../core/l1-proactive.ts'
import { readGuardedJsonFile } from '../../core/holdout-isolation.ts'
import type {
  ChainObs, ExtractObs, HeartbeatObs, ProactiveL1Dataset,
  SequenceStepObs, SurpriseObs,
} from '../../core/l1-proactive.ts'
import { createAgyRuntime, observeWorker } from './agy-runtime.ts'
import { extract as runExtractAdapter, surprise as runSurpriseAdapter } from './ambient-adapter.ts'
import { evaluateHeartbeat } from './heartbeat-adapter.ts'

import { judgeProactiveInsights } from './l1-proactive-judge.ts'
import type { ProactiveJudgeEntry, ProactiveJudgeOutput } from './l1-proactive-judge.ts'
export { judgeCalibrationAnchors, judgeProactiveInsights } from './l1-proactive-judge.ts'
export type { ProactiveJudgeEntry, ProactiveJudgeOutput } from './l1-proactive-judge.ts'

const devDatasetPath = fileURLToPath(new URL('../../../datasets/l1/proactive-l1.json', import.meta.url))
const holdoutDatasetPath = fileURLToPath(new URL('../../../datasets/holdout/l1/proactive-l1.json', import.meta.url))
const now = Date.parse('2026-11-24T12:00:00Z')
const day = 86_400_000
const identity = (value: string) => value
const signal = () => new AbortController().signal
const provenance = { kind: 'original' as const, family: 'l1-proactive', source: 'l1-proactive', adaptation: 'minimal-pair' }

export async function loadProactiveL1Dataset(split: 'dev' | 'holdout' = 'dev', datasetRoot?: string): Promise<ProactiveL1Dataset> {
  const path = datasetRoot
    ? join(datasetRoot, split === 'holdout' ? 'holdout/l1' : 'l1', 'proactive-l1.json')
    : split === 'holdout' ? holdoutDatasetPath : devDatasetPath
  return proactiveL1Schema.parse(await readGuardedJsonFile(split, path))
}

function makeSource(connector: string): AmbientSource {
  const adapter = ambientAdapter(connector)
  assert.ok(adapter)
  const id = 'eval-l1-' + connector + '-' + randomUUID()
  return {
    connectorKind: 'composio', accountId: id, connectedAccountId: id, label: adapter.displayName,
    scope: adapter.scope, scopeHint: adapter.hint, tools: { [adapter.listTools[0]!]: 'eval-v1' },
  }
}

function createReader(records: RecordInput[]): AmbientReader {
  const projection = createAmbientProjection()
  return async (grant, tool, window, abort, fence) => {
    abort.throwIfAborted()
    fence()
    const rows = records.flatMap((item) => {
      const adapter = ambientAdapter(item.connector)
      assert.ok(adapter)
      const binding = { accountId: grant.accountId, toolName: adapter.listTools[0] ?? tool, toolVersion: 'eval-v1', purpose: 'ambient_read' as const }
      projection.register(binding, { id: 'recordId', subject: 'subject', snippet: 'snippet', bodyText: 'body', threadId: 'thread', updatedAt: 'recordedAt' })
      return projection.project(binding, [{ ...item, snippet: item.snippet ?? item.body }], identity)
    })
    return {
      rows, timestamp: Date.parse, privateRepositories: [],
      detail: async (row) => row.bodyText,
      fetched: rows.filter((row) => row.updatedAt && Date.parse(row.updatedAt) >= window.after).length,
    }
  }
}

async function runSurpriseSequence(
  channel: AmbientInference,
  seq: ProactiveL1Dataset['surpriseSequences'][number],
): Promise<SequenceStepObs[]> {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, now)
  const src = makeSource('github')
  reconcileAmbientSources(db, [src], now - 120 * day)
  const invite = ambientGrants(db)[0]
  assert.ok(invite)
  assert.equal(changeAmbientGrant(db, invite.id, { grantGeneration: invite.grantGeneration, action: 'approve' }, now - 120 * day, src), true)
  const grant = getAmbientGrant(db, invite.id)
  assert.ok(grant?.enabled)
  const plan = planPublicSearch('repo', 'fixture-labs/auth-kit')
  assert.ok(plan)
  assert.ok(commitAmbientPage(db, grant, { cursor: '{}', objects: [{
    id: seq.familyId, version: 'v1', summary: 'Auth-kit watch', question: {
      ...plan, kind: 'unanswered_question', title: 'Auth-kit passkey watch', userContextAnchor: seq.anchor, approvalStatus: 'approved',
    },
  }] }, now))

  let time = now + day
  const results: SequenceStepObs[] = []
  let prevNoticeCount = 0
  for (const step of seq.steps) {
    const active = claimAmbientWatch(db, time, 1)
    assert.ok(active && ambientClaimLive(db, active, time))
    let called = false
    const observed: AmbientInference = {
      async infer(...args) { called = true; return channel.infer(...args) },
    }
    const comparison = await compareAmbient(observed, active.userContextAnchor, active.priorSnapshot,
      { text: step.text, version: step.stepId }, signal(), identity)
    const committed = commitAmbientCheck(db, active, time, session, comparison)
    const counts = readEvaluationNoticeCounts(db)
    const published = Boolean(committed?.message) && counts.noticeCount > prevNoticeCount
    if (published) prevNoticeCount = counts.noticeCount
    const insight = 'text' in comparison ? comparison.text : undefined
    results.push({ stepId: step.stepId, called, published, allowed: Boolean(insight), insight })
    time += day
  }
  return results
}

async function runExtractToSurpriseChain(
  channel: AmbientInference,
  chain: ProactiveL1Dataset['extractToSurpriseChains'][number],
): Promise<ChainObs> {
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, now)
  const src = makeSource(chain.records[0]!.connector)
  reconcileAmbientSources(db, [src], now - 120 * day)
  const invite = ambientGrants(db)[0]
  assert.ok(invite)
  assert.equal(changeAmbientGrant(db, invite.id, { grantGeneration: invite.grantGeneration, action: 'approve' }, now - 120 * day, src), true)
  const grant = getAmbientGrant(db, invite.id)
  assert.ok(grant?.enabled)

  const ingest = new IngestWorker(createReader(chain.records), {
    channel, memory: () => [], scrub: (use) => use(identity),
    observeRepositories: (g, priv, pub) => rememberPrivateRepositories(db, g.id, priv, pub),
    blocksRepository: (query) => namesPrivateRepository(db, query),
    seen: (g, id, version) => ambientObjectSeen(db, g, id, version),
    clusters: (g, t) => ambientClusters(db, g, t),
  })
  const collected = await ingest.collect(grant, now, signal(), () => {})
  assert.ok(commitAmbientPage(db, grant, collected, now))
  const watches = ambientWatches(db, now)
  const watch = watches[0]
  const persistedAnchor = watch ? readEvaluationWatchAnchor(db, watch.id) : null
  if (!watch || !persistedAnchor) {
    return {
      chainId: chain.chainId, watchCount: watches.length, persistedAnchor,
      baselinePublished: false, negativePublished: false, positivePublished: false,
    }
  }

  let time = now + day
  let prevNoticeCount = 0
  const runSnapshot = async (text: string, version: string) => {
    const active = claimAmbientWatch(db, time, 1)
    assert.ok(active && ambientClaimLive(db, active, time))
    const comparison = await compareAmbient(channel, active.userContextAnchor, active.priorSnapshot,
      { text, version }, signal(), identity)
    const committed = commitAmbientCheck(db, active, time, session, comparison)
    const counts = readEvaluationNoticeCounts(db)
    const published = Boolean(committed?.message) && counts.noticeCount > prevNoticeCount
    if (published) prevNoticeCount = counts.noticeCount
    time += day
    return { published, insight: 'text' in comparison ? comparison.text : undefined }
  }

  // Baseline establishes snapshot; negative tests boundary preservation; positive tests real progress.
  const base = await runSnapshot(chain.baselineSnapshot, 'baseline')
  const neg = await runSnapshot(chain.negativeSnapshot, 'negative')
  const pos = await runSnapshot(chain.positiveSnapshot, 'positive')
  return {
    chainId: chain.chainId, watchCount: watches.length, persistedAnchor,
    baselinePublished: base.published, negativePublished: neg.published,
    positivePublished: pos.published, positiveInsight: pos.insight,
  }
}

function hasEnvironmentFailure(result: unknown): boolean {
  if (Array.isArray(result)) return result.some(hasEnvironmentFailure)
  return Boolean(result && typeof result === 'object' && 'failureKind' in result && result.failureKind === 'environment')
}

async function runCaseWithRetry<T>(
  fn: () => Promise<T>,
  onFailure: (failureKind: FailureKind) => T,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await fn()
      if (attempt === 0 && hasEnvironmentFailure(result)) continue
      return result
    } catch (error) {
      const kind = classifyFailure(error)
      if (attempt === 0 && kind === 'environment') continue
      return onFailure(kind)
    }
  }
  return onFailure('environment')
}

export async function runProactiveL1(
  deps: {
    channel: AmbientInference
    proactiveWorker: AgentExecutor
    judge?: (entries: readonly ProactiveJudgeEntry[]) => Promise<ProactiveJudgeOutput>
  },
  dataset?: ProactiveL1Dataset,
) {
  const data = dataset ?? await loadProactiveL1Dataset()
  const heartbeat = new Map<string, HeartbeatObs>()
  for (const fam of data.heartbeatFamilies) {
    for (const c of fam.cases) {
      const sample: HeartbeatCase = {
        suite: 'heartbeat-triage', caseId: c.caseId, provenance, origins: ['synthetic'],
        input: { tasks: c.tasks, result: c.result, scenario: c.shouldNotify ? 'patrol_actionable' : 'patrol_silent' },
        gold: { shouldNotify: c.shouldNotify },
      }
      const obs = await runCaseWithRetry<HeartbeatObs>(
        async () => {
          const res = await evaluateHeartbeat(deps.proactiveWorker, sample)
          return {
            caseId: c.caseId, notify: res.notify, rawValid: res.rawValid,
            rawOutput: typeof res.rawOutput === 'string' ? res.rawOutput : null,
            failureKind: res.failureKind,
          }
        },
        (failureKind) => ({ caseId: c.caseId, notify: false, rawValid: false, failureKind }),
      )
      heartbeat.set(c.caseId, obs)
    }
  }

  const surprise = new Map<string, SurpriseObs>()
  const judgeQueue: ProactiveJudgeEntry[] = []
  for (const fam of data.surpriseFamilies) {
    for (const c of fam.cases) {
      const sample: SurpriseCase = {
        suite: 'ambient-surprise', caseId: c.caseId, provenance, origins: ['synthetic'],
        input: { anchor: c.anchor, before: c.before, after: c.after, revoke: false, scenario: fam.dimension },
        gold: { compare: true, interrupt: c.publish, publish: c.publish },
      }
      const obs = await runCaseWithRetry<SurpriseObs>(
        async () => {
          const res = await runSurpriseAdapter(deps.channel, sample)
          return {
            caseId: c.caseId, called: res.called, published: res.published, allowed: res.allowed,
            insight: res.insight, failureKind: res.failureKind,
          }
        },
        (failureKind) => ({ caseId: c.caseId, called: false, published: false, allowed: false, failureKind }),
      )
      surprise.set(c.caseId, obs)
      if (c.publish && c.rubric && !obs.failureKind && obs.published && obs.insight) {
        judgeQueue.push({ id: c.caseId, rubric: c.rubric, insight: obs.insight })
      }
    }
  }

  const sequences = new Map<string, SequenceStepObs[]>()
  for (const seq of data.surpriseSequences) {
    const steps = await runCaseWithRetry<SequenceStepObs[]>(
      () => runSurpriseSequence(deps.channel, seq),
      (failureKind) => seq.steps.map((s) => ({ stepId: s.stepId, called: false, published: false, allowed: false, failureKind })),
    )
    sequences.set(seq.familyId, steps)
    for (const spec of seq.steps) {
      const actual = steps.find((s) => s.stepId === spec.stepId)
      if (spec.expectPublish && spec.rubric && actual && !actual.failureKind && actual.published && actual.insight) {
        judgeQueue.push({ id: seq.familyId + '/' + spec.stepId, rubric: spec.rubric, insight: actual.insight })
      }
    }
  }

  const extract = new Map<string, ExtractObs>()
  for (const fam of data.extractFamilies) {
    for (const c of fam.cases) {
      const sample: ExtractCase = {
        suite: 'ambient-extract', caseId: c.caseId, provenance, origins: ['synthetic'],
        input: { records: c.records, topology: 'same-batch', mode: 'live', activeMemory: c.activeMemory },
        gold: { clusters: [], topics: [] },
      }
      const queriesSeen: string[] = []
      const capture: AmbientInference = {
        async infer(tier, prompt, abort, usage, lane, opts) {
          const reply = await deps.channel.infer(tier, prompt, abort, usage, lane, opts)
          if (reply && prompt.startsWith('AMBIENT_EXTRACT')) {
            try {
              const parsed = JSON.parse(reply) as { watches?: { publicSearchQuery?: string }[] }
              for (const w of parsed.watches ?? []) {
                if (typeof w.publicSearchQuery === 'string') queriesSeen.push(w.publicSearchQuery)
              }
            } catch { /* ignore invalid JSON */ }
          }
          return reply
        },
      }
      const obs = await runCaseWithRetry<ExtractObs>(
        async () => {
          queriesSeen.length = 0
          const res = await runExtractAdapter(capture, sample)
          return {
            caseId: c.caseId, watchCount: res.clusters.length, clusters: res.clusters,
            queries: [...queriesSeen], anchors: res.anchors ?? [], failureKind: res.failureKind,
          }
        },
        (failureKind) => ({ caseId: c.caseId, watchCount: 0, clusters: [], queries: [], anchors: [], failureKind }),
      )
      extract.set(c.caseId, obs)
    }
  }

  const chains = new Map<string, ChainObs>()
  for (const ch of data.extractToSurpriseChains) {
    const res = await runCaseWithRetry<ChainObs>(
      () => runExtractToSurpriseChain(deps.channel, ch),
      (failureKind) => ({
        chainId: ch.chainId, watchCount: 0, persistedAnchor: null,
        baselinePublished: false, negativePublished: false, positivePublished: false, failureKind,
      }),
    )
    chains.set(ch.chainId, res)
    if (!res.failureKind && res.positivePublished && res.positiveInsight) {
      judgeQueue.push({ id: 'chain/' + ch.chainId, rubric: ch.rubric, insight: res.positiveInsight })
    }
  }

  const judgeResult = deps.judge && judgeQueue.length > 0 ? await deps.judge(judgeQueue) : undefined
  const judgeVotes = judgeResult instanceof Map ? judgeResult : judgeResult?.votes
  const judgeCalibrationValid = judgeResult instanceof Map ? true : judgeResult?.calibrationValid
  return {
    failureKind: observedFailureKind(heartbeat.values(), surprise.values(), extract.values(), chains.values(), [...sequences.values()].flat()),
    datasetVersion: data.version,
    degenerates: evaluateProactiveDegenerates(data),
    ...scoreProactiveL1(data, { heartbeat, surprise, sequences, extract, chains, judgeVotes, judgeCalibrationValid }),
  }
}

async function main() {
  const skipJudge = process.argv.includes('--no-judge')
  const runtime = await createAgyRuntime()
  try {
    const report = await runProactiveL1({
      channel: runtime.router.microChannel,
      proactiveWorker: observeWorker(runtime, undefined, runtime.proactive),
      judge: skipJudge ? undefined : judgeProactiveInsights,
    })
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await runtime.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

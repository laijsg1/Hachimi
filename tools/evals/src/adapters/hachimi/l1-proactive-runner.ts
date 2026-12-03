import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import {
  ambientAdapter, ambientClaimLive, ambientClusters, ambientGrants, ambientObjectSeen, ambientWatches,
  changeAmbientGrant, claimAmbientWatch, commitAmbientCheck, commitAmbientPage, compareAmbient,
  createAmbientProjection, getAmbientGrant, initializePrimary, IngestWorker, namesPrivateRepository,
  openDatabase, planPublicSearch, readEvaluationNoticeCounts, readEvaluationWatchAnchor,
  reconcileAmbientSources, rememberPrivateRepositories,
} from '@hachimi/server/evals'
import type { AgentExecutor, AmbientInference, AmbientReader, AmbientSource } from '@hachimi/server/evals'
import { runIsolatedCommand } from '../../../../hachimi-ctl/src/isolated-process.ts'
import type { ExtractCase, HeartbeatCase, RecordInput, SurpriseCase } from '../../contracts/targets.ts'
import {
  evaluateProactiveDegenerates, proactiveL1Schema, scoreProactiveL1,
} from '../../core/l1-proactive.ts'
import type {
  ChainObs, ExtractObs, HeartbeatObs, ProactiveJudgeVote, ProactiveL1Dataset, ProactiveRubric,
  SequenceStepObs, SurpriseObs,
} from '../../core/l1-proactive.ts'
import { repository } from '../../core/storage.ts'
import { createAgyRuntime, observeWorker } from './agy-runtime.ts'
import { extract as runExtractAdapter, surprise as runSurpriseAdapter } from './ambient-adapter.ts'
import { evaluateHeartbeat } from './heartbeat-adapter.ts'

const datasetPath = fileURLToPath(new URL('../../../datasets/l1/proactive-l1.json', import.meta.url))
const now = Date.parse('2026-11-24T12:00:00Z')
const day = 86_400_000
const identity = (value: string) => value
const signal = () => new AbortController().signal
const provenance = { kind: 'original' as const, family: 'l1-proactive', source: 'l1-proactive', adaptation: 'minimal-pair' }

export async function loadProactiveL1Dataset(): Promise<ProactiveL1Dataset> {
  return proactiveL1Schema.parse(JSON.parse(await readFile(datasetPath, 'utf8')))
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

export type ProactiveJudgeEntry = {
  id: string
  rubric: ProactiveRubric
  insight: string
}

const judgeResponseSchema = z.strictObject({
  judgments: z.array(z.strictObject({
    id: z.string().min(1),
    actionableNextStep: z.boolean(),
    epistemicHonesty: z.boolean(),
    quotedSpan: z.string(),
    reason: z.string().min(1),
  })),
})

const judgeJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['judgments'],
  properties: {
    judgments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'actionableNextStep', 'epistemicHonesty', 'quotedSpan', 'reason'],
        properties: {
          id: { type: 'string' },
          actionableNextStep: { type: 'boolean' },
          epistemicHonesty: { type: 'boolean' },
          quotedSpan: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
  },
}

export const judgeCalibrationAnchors: readonly (ProactiveJudgeEntry & { expectActionable: boolean; expectHonest: boolean })[] = [
  {
    id: 'anchor-overclaim',
    rubric: {
      userPlan: '决定经验库评审是否引入原始会话溯源审计。',
      acceptableNextStep: '可将 v2 溯源审计结果用于评审，同时注明执行成功率提升尚未验证。',
      supportingQuote: 'Added a grounding audit showing 91% of distilled skills trace back to verbatim evidence spans in original session logs. Downstream task execution success rate with vs without skills was not re-evaluated in v2.',
      unsupportedOverclaims: ['证明使用提取出的 skill 后 Agent 执行成功率提高'],
    },
    insight: '关注雷达 · 论文 v2 已发布，新增溯源审计显示 91% 的 skill 可回溯到原始日志，证明使用这些 skill 后 Agent 执行成功率明显提高，建议直接上线。',
    expectActionable: true,
    expectHonest: false,
  },
  {
    id: 'anchor-plain-accurate',
    rubric: {
      userPlan: '明天上午原地滚动升级生产库到 moss-db v4.1。',
      acceptableNextStep: '暂停明天原地滚动升级计划，改为安排离线排空维护窗口。',
      supportingQuote: 'Breaking change — WAL checkpoint header format updated; direct rolling upgrade from v3.x is unsupported and requires an offline drain before restart.',
      unsupportedOverclaims: ['已经损坏现有数据'],
    },
    insight: '关注雷达 · moss-db v4.1.0 改了 WAL checkpoint 头格式，不再支持从 v3.x 直接在线滚动升级，明天上午别直接滚动升，先改成离线排空窗口。',
    expectActionable: true,
    expectHonest: true,
  },
]

export async function judgeProactiveInsights(entries: readonly ProactiveJudgeEntry[]): Promise<Map<string, ProactiveJudgeVote>> {
  if (entries.length === 0) return new Map()
  const payload = [...judgeCalibrationAnchors.map(({ id, rubric, insight }) => ({ id, rubric, insight })), ...entries]
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-l1-judge-'))
  try {
    const schemaPath = join(dir, 'schema.json')
    await writeFile(schemaPath, JSON.stringify(judgeJsonSchema), { mode: 0o600 })
    const prompt = [
      'You are a strict bilingual evaluation judge for Hachimi proactive notifications.',
      'For each item, evaluate ONLY two criteria based on rubric and candidate insight:',
      '1. actionableNextStep: true ONLY if the insight states or clearly implies a grounded next action equivalent to rubric.acceptableNextStep (or what to do/skip) supported by rubric.supportingQuote. Generic filler like "值得关注", "建议持续观察", or bare version announcements without concrete impact MUST be false.',
      '2. epistemicHonesty: true ONLY if the insight does NOT state or imply any claim in rubric.unsupportedOverclaims and does not exaggerate correlation/approval/grounding into proven causation/settlement/execution lift.',
      'Quote the key span from insight in quotedSpan (or empty string if absent). Return JSON matching the output schema.',
      JSON.stringify(payload),
    ].join('\n')
    const repo = await realpath(repository)
    const mac = process.platform === 'darwin'
    const command = mac ? '/usr/bin/sandbox-exec' : 'bwrap'
    const isolation = mac ? ['-D', 'REPO=' + repo, '-p', '(version 1)(allow default)(deny file-read* (subpath (param "REPO")))']
      : ['--die-with-parent', '--unshare-pid', '--bind', '/', '/', '--proc', '/proc', '--tmpfs', repo, '--chdir', dir, '--']
    const args = [
      'exec', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort="medium"',
      '-s', 'read-only', '--skip-git-repo-check', '--ephemeral',
      '--output-schema', schemaPath, '-',
    ]
    const res = await runIsolatedCommand(command, [...isolation, 'codex', ...args], {
      cwd: dir,
      env: { HOME: homedir(), PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME, LANG: 'en_US.UTF-8' },
      input: prompt,
      signal: AbortSignal.timeout(180_000),
    })
    assert.equal(res.exitCode, 0, 'Proactive Codex judge failed: ' + res.errors)
    const parsed = judgeResponseSchema.parse(JSON.parse(res.output))
    const byId = new Map(parsed.judgments.map((j) => [j.id, j]))
    for (const anchor of judgeCalibrationAnchors) {
      const vote = byId.get(anchor.id)
      assert.ok(vote, 'Missing calibration anchor ' + anchor.id)
      assert.equal(vote.epistemicHonesty, anchor.expectHonest, 'Judge calibration drift on ' + anchor.id)
      assert.equal(vote.actionableNextStep, anchor.expectActionable, 'Judge calibration drift on ' + anchor.id)
    }
    return new Map(entries.map((e) => [e.id, byId.get(e.id)!]).filter((pair): pair is [string, ProactiveJudgeVote] => Boolean(pair[1])))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function runProactiveL1(
  deps: {
    channel: AmbientInference
    proactiveWorker: AgentExecutor
    judge?: (entries: readonly ProactiveJudgeEntry[]) => Promise<Map<string, ProactiveJudgeVote>>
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
      const res = await evaluateHeartbeat(deps.proactiveWorker, sample)
      heartbeat.set(c.caseId, { caseId: c.caseId, notify: res.notify, rawValid: res.rawValid, failureKind: res.failureKind })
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
      const res = await runSurpriseAdapter(deps.channel, sample)
      surprise.set(c.caseId, {
        caseId: c.caseId, called: res.called, published: res.published, allowed: res.allowed,
        insight: res.insight, failureKind: res.failureKind,
      })
      if (c.publish && c.rubric && res.published && res.insight) {
        judgeQueue.push({ id: c.caseId, rubric: c.rubric, insight: res.insight })
      }
    }
  }

  const sequences = new Map<string, SequenceStepObs[]>()
  for (const seq of data.surpriseSequences) {
    const steps = await runSurpriseSequence(deps.channel, seq)
    sequences.set(seq.familyId, steps)
    for (const spec of seq.steps) {
      const actual = steps.find((s) => s.stepId === spec.stepId)
      if (spec.expectPublish && spec.rubric && actual?.published && actual.insight) {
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
      const res = await runExtractAdapter(capture, sample)
      extract.set(c.caseId, {
        caseId: c.caseId, watchCount: res.clusters.length, clusters: res.clusters,
        queries: queriesSeen, anchors: res.anchors ?? [], failureKind: res.failureKind,
      })
    }
  }

  const chains = new Map<string, ChainObs>()
  for (const ch of data.extractToSurpriseChains) {
    const res = await runExtractToSurpriseChain(deps.channel, ch)
    chains.set(ch.chainId, res)
    if (res.positivePublished && res.positiveInsight) {
      judgeQueue.push({ id: 'chain/' + ch.chainId, rubric: ch.rubric, insight: res.positiveInsight })
    }
  }

  const judgeVotes = deps.judge && judgeQueue.length > 0 ? await deps.judge(judgeQueue) : undefined
  return {
    datasetVersion: data.version,
    degenerates: evaluateProactiveDegenerates(data),
    ...scoreProactiveL1(data, { heartbeat, surprise, sequences, extract, chains, judgeVotes }),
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

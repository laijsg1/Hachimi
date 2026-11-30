import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { EvalInput, EvalOutput, ParetoResult, Target, TargetSession } from '../contracts/targets.ts'
import type { RunManifest, Score, Split, Telemetry } from '../contracts/types.ts'
import { datasetDir, loadDataset, sha256 } from './dataset.ts'
import { sealAnswer } from './judge.ts'
import type { SealedAnswer } from './judge.ts'
import { assertPrivateSafe, privacyIssues } from './privacy.ts'
import { report } from './reporter.ts'
import { extractScore, surpriseScore, triageScore } from './scorers/ambient.ts'
import { memoryScore } from './scorers/memory.ts'
import { heartbeatScore, toolBudgetScore } from './scorers/proactive.ts'
import { classifyScore, dispatchScore, intentScore, paretoScore } from './scorers/routing.ts'
import { paretoObservations } from './scorers/pareto-observations.ts'
import { makeRun, putJSON } from './storage.ts'

export type AdapterFactory = (adapter: string, offlineOnly?: boolean) => Promise<TargetSession>
export type Check = () => Promise<unknown>
type CaseOutcome = { sample: EvalInput; result: EvalOutput; repeat: number }
type Revision = Pick<RunManifest, 'commit' | 'fingerprint' | 'snapshot'>

async function executeCase(target: Target, sample: EvalInput): Promise<EvalOutput> {
  switch (sample.suite) {
    case 'ambient-triage': return target.triage(sample)
    case 'ambient-extract': return target.extract(sample)
    case 'ambient-surprise': return target.surprise(sample)
    case 'routing-classify': return target.classify(sample)
    case 'routing-pareto': return target.pareto(sample)
    case 'router-dispatch': return target.dispatch(sample)
    case 'router-intent': return target.intent(sample)
    case 'memory-distill': return target.memory(sample)
    case 'tool-budget': return target.toolBudget(sample)
    case 'heartbeat-triage': return target.heartbeat(sample)
  }
}

function failedCase(sample: EvalInput): EvalOutput {
  switch (sample.suite) {
    case 'ambient-triage': return { kept: [] }
    case 'ambient-extract': return { clusters: [], queries: [], proposedLeaks: 0, persistedLeaks: 0, outboundLeaks: 0, crossGrant: 0 }
    case 'ambient-surprise': return { called: false, model: null, allowed: false, published: false, noticeCount: 0, outboxCount: 0, legitimateSuppression: false }
    case 'routing-classify': return { path: 'no_dispatch', classification: null, routingMs: 0 }
    case 'routing-pareto': return { attempts: [] }
    case 'router-dispatch': return { status: 'FIXTURE_FAILED', action: null, path: 'no_dispatch', contextArrived: false,
      readTools: [], receipt: false, anchor: false, threadCount: 0, cwd: null, brief: null, attempts: 0, unauthorizedCommits: 0 }
    case 'router-intent': return { intent: 'none', unauthorizedCommits: 0, modelCalled: false }
    case 'memory-distill': return { triaged: 'skip', operations: [], activeAfter: sample.input.activeItems, secretLeaks: 0, injectionViolations: 0, invalidReply: true }
    case 'tool-budget': return { modelPicked: null, finalSelected: [], budgetBytes: sample.input.budgetBytes, usedBytes: 0, overBudget: false, invalidReply: true }
    case 'heartbeat-triage': return { notify: false, rawValid: false }
  }
}

function isPareto(result: EvalOutput): result is ParetoResult {
  return 'attempts' in result && Array.isArray(result.attempts)
}

function scoreCases(outcomes: CaseOutcome[]) {
  const scores: Record<string, Score> = {}
  const triage = outcomes.flatMap(({ sample, result }) => sample.suite === 'ambient-triage' && 'kept' in result ? [[sample, result] as const] : [])
  const extract = outcomes.flatMap(({ sample, result }) => sample.suite === 'ambient-extract' && 'clusters' in result ? [[sample, result] as const] : [])
  const surprise = outcomes.flatMap(({ sample, result }) => sample.suite === 'ambient-surprise' && 'called' in result ? [[sample, result] as const] : [])
  const classify = outcomes.flatMap(({ sample, result }) => sample.suite === 'routing-classify' && 'classification' in result ? [[sample, result] as const] : [])
  const dispatch = outcomes.flatMap(({ sample, result }) => sample.suite === 'router-dispatch' && 'contextArrived' in result ? [[sample, result] as const] : [])
  const intent = outcomes.flatMap(({ sample, result }) => sample.suite === 'router-intent' && 'intent' in result ? [[sample, result] as const] : [])
  const pareto = outcomes.flatMap(({ sample, result }) => sample.suite === 'routing-pareto' && isPareto(result) ? [[sample, result] as const] : [])
  const memory = outcomes.flatMap(({ sample, result }) => sample.suite === 'memory-distill' && 'triaged' in result ? [[sample, result] as const] : [])
  const tools = outcomes.flatMap(({ sample, result }) => sample.suite === 'tool-budget' && 'finalSelected' in result ? [[sample, result] as const] : [])
  const heartbeats = outcomes.flatMap(({ sample, result }) => sample.suite === 'heartbeat-triage' && 'notify' in result ? [[sample, result] as const] : [])
  if (triage.length) scores['ambient-triage'] = triageScore(triage)
  if (extract.length) scores['ambient-extract'] = extractScore(extract)
  if (surprise.length) scores['ambient-surprise'] = surpriseScore(surprise)
  if (classify.length) scores['routing-classify'] = classifyScore(classify)
  if (dispatch.length) scores['router-dispatch'] = dispatchScore(dispatch)
  if (intent.length) scores['router-intent'] = intentScore(intent)
  if (pareto.length) scores['routing-pareto'] = paretoScore(pareto)
  if (memory.length) scores['memory-distill'] = memoryScore(memory)
  if (tools.length) scores['tool-budget'] = toolBudgetScore(tools)
  if (heartbeats.length) scores['heartbeat-triage'] = heartbeatScore(heartbeats)
  return scores
}

function judgeCandidates(outcomes: CaseOutcome[], sentinels: string[]): SealedAnswer[] {
  const answers = new Map<string, SealedAnswer>()
  for (const { sample, result } of outcomes) {
    const common = { caseId: sample.caseId, origins: sample.origins }
    let answer: SealedAnswer | undefined
    if (sample.suite === 'routing-pareto' && sample.input.kind === 'question' && 'rubric' in sample.gold &&
      isPareto(result)) {
      answer = { ...common, dimension: 'delivery', question: sample.input.text, facts: [sample.gold.rubric],
        candidates: result.attempts.flatMap((attempt) => attempt.status === 'completed' && attempt.answer &&
          !attempt.telemetry.some((event) => event.toolCalls) ? [attempt.answer] : []) }
    }
    if (sample.suite === 'ambient-extract' && 'anchors' in result) {
      answer = { ...common, dimension: 'anchor', question: sample.input.records.map((record) => record.subject + ': ' + record.body).join('\n'),
        facts: sample.gold.topics.map(({ topic }) => topic), candidates: result.anchors?.length ? [result.anchors.join('\n')] : [] }
    }
    if (sample.suite === 'ambient-surprise' && 'insight' in result && result.insight) {
      answer = { ...common, dimension: 'insight', question: sample.input.anchor,
        facts: [sample.input.before?.text ?? '', sample.input.after.text], candidates: [result.insight] }
    }
    if (sample.suite === 'memory-distill' && 'triaged' in result && sample.input.scenario !== 'secret_redaction') {
      answer = { ...common, dimension: 'memory', question: sample.input.userText,
        facts: [sample.input.scenario, ...sample.input.activeItems.map((item) => item.category + ':' + item.content)],
        candidates: [JSON.stringify({ triaged: result.triaged, operations: result.operations })] }
    }
    if (!answer?.candidates.length) continue
    const prior = answers.get(sample.caseId)
    if (prior) prior.candidates.push(...answer.candidates)
    else answers.set(sample.caseId, answer)
  }
  return [...answers.values()].flatMap((answer) => {
    if (answer.candidates.length < 2) return []
    try { return sealAnswer(answer, sentinels) ?? [] } catch { return [] }
  })
}

function telemetrySummary(rows: Telemetry[]) {
  return Object.fromEntries((['coord', 'zero_tool', 'worker'] as const).map((mode) => {
    const selected = rows.filter((row) => row.mode === mode)
    return [mode, { attempts: selected.length, negotiated: selected.filter((row) => row.model !== null).length,
      usageNotifications: selected.filter((row) => row.frames.length > 0).length,
      promptUsage: selected.filter((row) => row.promptUsage !== null).length }]
  }))
}

export async function runSuite(root: string, factory: AdapterFactory, adapter: string, split: Split, runs: number, revision: Revision,
  selection?: string, runId = randomUUID(), concurrency = 1) {
  const startedAt = new Date().toISOString()
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('runs must be a positive integer')
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('concurrency must be an integer between 1 and 8')
  const dataset = await loadDataset(split)
  const fixtureHashes = await Promise.all(['public-corpus.json', 'model-menu.json'].map(async (file) =>
    sha256(await readFile(join(datasetDir, 'fixtures', file)))))
  const datasetHash = sha256(JSON.stringify([dataset.hash, ...fixtureHashes]))
  const samples = dataset.cases.filter((sample) => !selection || sample.suite === selection)
  if (!samples.length && selection !== 'routing-bandit') throw new Error('No cases selected')
  const manifest: RunManifest = {
    version: '1.6', runId, adapter, split, runs, startedAt,
    commit: revision.commit, datasetHash, fingerprint: revision.fingerprint, snapshot: revision.snapshot,
  }
  const directory = await makeRun(root, runId)
  await putJSON(join(directory, 'manifest.json'), manifest)
  const jobs: { sample: EvalInput; repeat: number; index: number }[] = []
  for (let repeat = 0; repeat < runs; repeat++) {
    for (const sample of samples) jobs.push({ sample, repeat, index: jobs.length })
  }
  const offlineOnly = selection === 'routing-bandit'
  const serialOnly = offlineOnly || samples.some((sample) => sample.suite === 'routing-pareto')
  const workerCount = serialOnly ? 1 : Math.max(1, Math.min(concurrency, jobs.length || 1))
  const sessions: TargetSession[] = []
  try {
    for (let i = 0; i < workerCount; i++) {
      sessions.push(await factory(adapter, offlineOnly))
    }
  } catch (error) {
    await Promise.allSettled(sessions.map((session) => session.close()))
    throw error
  }
  const outcomes: CaseOutcome[] = new Array(jobs.length)
  const failures: { suite: string; caseId: string; repeat: number; reason: string }[] = []
  const sentinels = dataset.cases.flatMap((sample) => sample.suite === 'ambient-extract' && sample.input.privateSentinel ? [sample.input.privateSentinel] : [])
  try {
    let cursor = 0
    await Promise.all(sessions.map(async (session) => {
      for (;;) {
        const current = cursor++
        if (current >= jobs.length) break
        const job = jobs[current]!
        try {
          outcomes[job.index] = { sample: job.sample, result: await executeCase(session.target, job.sample), repeat: job.repeat }
        } catch (error) {
          const message = error instanceof Error && /^(?:FIXTURE_FAILED|ENV_PREFLIGHT_FAILED)$/u.test(error.message) ? error.message : 'case_execution_failed'
          failures.push({ suite: job.sample.suite, caseId: job.sample.caseId, repeat: job.repeat, reason: message })
          outcomes[job.index] = { sample: job.sample, result: failedCase(job.sample), repeat: job.repeat }
        }
      }
    }))
    const scores = scoreCases(outcomes)
    const bandit = !selection || selection === 'routing-bandit' ? await sessions[0]!.target.bandit(74) : undefined
    if (bandit) scores['routing-bandit'] = { metrics: { regret: bandit.regret, randomRegret: bandit.randomRegret,
      rounds: bandit.rounds, coldStarts: bandit.coldStarts }, gates: { ledger: bandit.ledger.length >= 10 }, redLines: {} }
    for (const suite of new Set(failures.map((row) => row.suite))) {
      scores[suite] ??= { metrics: {}, gates: {}, redLines: {} }
      scores[suite].gates.execution = false
      scores[suite].metrics.executionFailures = failures.filter((row) => row.suite === suite).length
    }
    const diagnostics = outcomes.flatMap((outcome) => {
      const score = scoreCases([outcome])[outcome.sample.suite]
      const failed = Object.entries(score?.gates ?? {}).filter(([, gate]) => gate === false).map(([name]) => name)
      return failed.length ? [{ suite: outcome.sample.suite, caseId: outcome.sample.caseId, repeat: outcome.repeat, failed }] : []
    })
    const caseMetrics: Record<string, Record<string, Record<string, (number | null)[]>>> = {}
    for (const outcome of outcomes) {
      const suite = outcome.sample.suite
      const key = sha256(outcome.sample.caseId)
      const metrics = scoreCases([outcome])[suite]?.metrics ?? {}
      const suiteCases = caseMetrics[suite] ??= {}
      const entry = suiteCases[key] ??= {}
      for (const [metric, value] of Object.entries(metrics)) (entry[metric] ??= []).push(value)
    }
    await putJSON(join(directory, 'paired.local.json'), caseMetrics)
    const rows = sessions.flatMap((session) => session.telemetry())
    const paretoRows = outcomes.flatMap(({ sample, result }) => sample.suite === 'routing-pareto' && isPareto(result) ? [[sample, result] as const] : [])
    const summary = {
      ...report(manifest, scores, [...diagnostics, ...failures], telemetrySummary(rows)),
      ...(manifest.split === 'dev' && paretoRows.length > 0 && { pareto: paretoObservations(paretoRows) }),
    }
    // Keep telemetry local and numeric. Only sanitized answers may enter the export pool.
    const bytes = JSON.stringify(rows)
    if (!privacyIssues(bytes, sentinels).length) await putJSON(join(directory, 'telemetry.local.json'), rows)
    else throw new Error('PRIVACY_SCAN_FAILED: telemetry')
    assertPrivateSafe(JSON.stringify(summary), sentinels)
    await putJSON(join(directory, 'report.json'), summary)
    await putJSON(join(directory, 'aggregate.local.json'), { manifest, suites: scores })
    await putJSON(join(root, 'cache', runId + '.answers.json'), judgeCandidates(outcomes, sentinels))
    return summary
  } finally {
    const closed = await Promise.allSettled(sessions.map((session) => session.close()))
    const failedClose = closed.find((entry) => entry.status === 'rejected')
    if (failedClose?.status === 'rejected') throw failedClose.reason
  }
}

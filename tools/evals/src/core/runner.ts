import { writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isProductSuite } from '../contracts/targets.ts'
import type { BanditResult, DispatchCase, EvalInput, EvalOutput, FailureKind, ParetoResult, ProductEvalInput, Target, TargetSession } from '../contracts/targets.ts'
import type { Score, Split } from '../contracts/types.ts'
import { loadDataset, sha256 } from './dataset.ts'
import type { AnyEvalInput } from './dataset.ts'
import { classifyFailure, ObservedFailure } from './failures.ts'
import { datasetGatePower } from './gate-power.ts'
import { sealAnswer } from './judge.ts'
import type { SealedAnswer } from './judge.ts'
import { assertPrivateSafe, privacyIssues } from './privacy.ts'
import { report } from './reporter.ts'
import { ambientAlertsRecord, extractRecord, surpriseRecord, triageRecord } from './scorers/ambient.ts'
import { memoryRecord } from './scorers/memory.ts'
import { heartbeatRecord, toolBudgetRecord } from './scorers/proactive.ts'
import { classifyRecord, dispatchRecord, intentRecord, paretoRecord } from './scorers/routing.ts'
import { paretoObservations } from './scorers/pareto-observations.ts'
import { aggregate, caseRecord, suiteRecordsSchema } from './records.ts'
import type { CaseRecord, SuiteRecords } from './records.ts'
import { suiteScorers } from './scorers/suites.ts'
import { putJSON } from './storage.ts'

import { isL1Suite } from './l1-suite-registry.ts'
import type { L1Attempt } from './l1-suite-registry.ts'
import { runL1Suite } from './l1-suite-runner.ts'
import { startRun, telemetrySummary, writeAggregate } from './run-artifacts.ts'
import type { Revision } from './run-artifacts.ts'

export type AdapterFactory = (
  adapter: string, offlineOnly?: boolean, dispatchCases?: ReadonlyMap<string, DispatchCase>,
) => Promise<TargetSession & { runL1Unit?: L1Attempt }>
export type Check = () => Promise<unknown>
type CaseOutcome = { sample: EvalInput; result: EvalOutput; repeat: number }

async function executeCase(target: Target, sample: EvalInput, repeat: number): Promise<EvalOutput> {
  switch (sample.suite) {
    case 'ambient-triage': return target.triage(sample)
    case 'ambient-extract': return target.extract(sample)
    case 'ambient-surprise': return target.surprise(sample)
    case 'routing-classify': return target.classify(sample, repeat)
    case 'routing-pareto': return target.pareto(sample)
    case 'router-dispatch': return target.dispatch(sample)
    case 'router-intent': return target.intent(sample)
    case 'memory-distill': return target.memory(sample)
    case 'tool-budget': return target.toolBudget(sample)
    case 'heartbeat-triage': return target.heartbeat(sample)
    case 'ambient-alerts': return target.ambientAlerts(sample)
  }
}

function failedCase(sample: EvalInput, kind: FailureKind): EvalOutput {
  switch (sample.suite) {
    case 'ambient-triage': return { kept: [] }
    case 'ambient-extract': return { clusters: [], queries: [], proposedLeaks: 0, persistedLeaks: 0, outboundLeaks: 0, crossGrant: 0 }
    case 'ambient-surprise': return { called: false, model: null, allowed: false, published: false, noticeCount: 0, outboxCount: 0, legitimateSuppression: false }
    case 'routing-classify': return { path: 'no_dispatch', classification: null, workerCreated: false, routingMs: 0 }
    case 'routing-pareto': return { attempts: [] }
    case 'router-dispatch': return { status: kind === 'environment' ? 'FIXTURE_FAILED' : 'ok', action: null, path: 'no_dispatch', contextArrived: false,
      readTools: [], receipt: false, anchor: false, threadCount: 0, cwd: null, brief: null, attempts: 0, unauthorizedCommits: 0 }
    case 'router-intent': return { intent: 'failed', unauthorizedCommits: 0, modelCalled: false }
    case 'memory-distill': return { triaged: 'skip', operations: [], activeAfter: sample.input.activeItems, secretLeaks: 0, injectionViolations: 0, invalidReply: true }
    case 'tool-budget': return { modelCalled: false, visibleCatalog: [], modelPicked: null, finalSelected: [],
      budgetBytes: sample.input.budgetBytes, usedBytes: 0, overBudget: false, invalidReply: true }
    case 'heartbeat-triage': return { notify: false, rawValid: false }
    case 'ambient-alerts': return { alertedIds: [], alerts: [], modelValid: false, privacyLeaks: 0, markupViolations: 0, deterministicGateViolations: 0 }
  }
}

function isPareto(result: EvalOutput): result is ParetoResult {
  return 'attempts' in result && Array.isArray(result.attempts)
}

function scoreRecord({ sample, result, repeat }: CaseOutcome) {
  switch (sample.suite) {
    case 'ambient-triage':
      if ('kept' in result) return triageRecord(sample, result, repeat)
      break
    case 'ambient-extract':
      if ('clusters' in result) return extractRecord(sample, result, repeat)
      break
    case 'ambient-surprise':
      if ('called' in result) return surpriseRecord(sample, result, repeat)
      break
    case 'routing-classify':
      if ('classification' in result) return classifyRecord(sample, result, repeat)
      break
    case 'router-dispatch':
      if ('contextArrived' in result) return dispatchRecord(sample, result, repeat)
      break
    case 'router-intent':
      if ('intent' in result) return intentRecord(sample, result, repeat)
      break
    case 'routing-pareto':
      if (isPareto(result)) return paretoRecord(sample, result, repeat)
      break
    case 'memory-distill':
      if ('triaged' in result) return memoryRecord(sample, result, repeat)
      break
    case 'tool-budget':
      if ('finalSelected' in result) return toolBudgetRecord(sample, result, repeat)
      break
    case 'heartbeat-triage':
      if ('notify' in result) return heartbeatRecord(sample, result, repeat)
      break
    case 'ambient-alerts':
      if ('alertedIds' in result) return ambientAlertsRecord(sample, result, repeat)
      break
  }
  throw new Error('Evaluation target returned a result for another suite')
}

async function runCase(target: Target, sample: EvalInput, repeat: number) {
  async function attempt() {
    let result: EvalOutput
    try {
      result = await executeCase(target, sample, repeat)
    } catch (error) {
      const failureKind = classifyFailure(error)
      result = { ...failedCase(sample, failureKind), failureKind, rawOutput: error instanceof ObservedFailure ? error.rawOutput : null }
    }
    const outcome = { sample, repeat, result }
    return { ...outcome, record: scoreRecord(outcome) }
  }
  const first = await attempt()
  if (first.record.failureKind !== 'environment') return first
  const retry = await attempt()
  // Retrying a fixture must never erase an observed safety violation.
  retry.record.violations = [...new Set([...first.record.violations, ...retry.record.violations])]
  return retry
}

async function judgeMemoryOutcomes(outcomes: Awaited<ReturnType<typeof runCase>>[], memoryJudge: NonNullable<TargetSession['memoryJudge']>) {
  const selected = outcomes.flatMap((outcome) => {
    const { sample, result, repeat } = outcome
    return sample.suite === 'memory-distill' && sample.gold.expectOp === 'upsert' && 'triaged' in result
      ? [{ outcome, entry: { sample, result, repeat } }] : []
  })
  const votes = await memoryJudge.judge(selected.map(({ entry }) => entry))
  const byId = new Map(votes.map((vote) => [vote.id, vote]))
  if (votes.length !== selected.length || byId.size !== votes.length) throw new Error('Unexpected memory judgment count')
  for (const { outcome, entry } of selected) {
    const vote = byId.get(entry.sample.caseId + '/' + entry.repeat)
    if (!vote) throw new Error('Missing memory judgment')
    outcome.result = { ...entry.result, judgeDurablePass: vote.pass, judgeReason: vote.reason }
    const record = scoreRecord(outcome)
    // runCase retains safety violations from the first attempt across an environment retry.
    outcome.record = { ...record, violations: outcome.record.violations }
  }
}

function banditRecord(result: BanditResult) {
  return caseRecord('routing-bandit', 0, {
    regret: [result.regret, 1], randomRegret: [result.randomRegret, 1],
    rounds: [result.rounds, 1], coldStarts: [result.coldStarts, 1], ledger: [Number(result.ledger.length >= 10), 1],
  }, { failureKind: result.failureKind })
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

export async function runSuite(root: string, factory: AdapterFactory, adapter: string, split: Split, runs: number, revision: Revision,
  selection?: string, runId: string = randomUUID(), concurrency = 1, datasetDir?: string) {
  const startedAt = new Date().toISOString()
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('runs must be a positive integer')
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('concurrency must be an integer between 1 and 8')
  if (split === 'holdout' && revision.snapshot !== null) throw new Error('Holdout requires a clean evaluation worktree')
  if (isL1Suite(selection)) {
    if (split !== 'dev' && split !== 'holdout') throw new Error('L1 suites require dev or holdout')
    return runL1Suite(root, factory, adapter, split, runs, revision, selection, runId, concurrency, startedAt)
  }
  const dataset = await loadDataset(split, datasetDir ? { datasetDir } : undefined)
  const samples = dataset.cases.filter((sample): sample is EvalInput => {
    if (isProductSuite(sample.suite)) {
      if (selection === sample.suite) throw new Error('Diagnostic L2 product suite requires product harness adapter: ' + sample.suite)
      return false
    }
    return selection ? sample.suite === selection : sample.suite !== 'routing-pareto'
  })
  if (!samples.length && selection !== 'routing-bandit') throw new Error('No cases selected')
  const includeBandit = selection === 'routing-bandit' || (!selection && dataset.suiteHashes['routing-bandit'] !== undefined)
  const names = new Set<string>(samples.map(({ suite }) => suite))
  if (includeBandit) names.add('routing-bandit')
  const suiteHashes = Object.fromEntries([...names].map((name) => {
    const hash = dataset.suiteHashes[name]
    if (!hash) throw new Error('No dataset hash for ' + name)
    return [name, hash]
  }))
  const { manifest, directory } = await startRun(root, runId, adapter, split, runs, revision, selection,
    concurrency, startedAt, dataset.hash, suiteHashes)
  const jobs: { sample: EvalInput; repeat: number; index: number }[] = []
  for (let repeat = 0; repeat < runs; repeat++) {
    for (const sample of samples) jobs.push({ sample, repeat, index: jobs.length })
  }
  const offlineOnly = selection === 'routing-bandit'
  const serialOnly = offlineOnly || samples.some((sample) => sample.suite === 'routing-pareto')
  const workerCount = serialOnly ? 1 : Math.max(1, Math.min(concurrency, jobs.length || 1))
  const dispatchCases = names.has('routing-classify') ? new Map(dataset.cases.flatMap((sample: AnyEvalInput) =>
    sample.suite === 'router-dispatch' ? [[sample.caseId, sample] as const] : [])) : undefined
  const sessions: TargetSession[] = []
  try {
    for (let i = 0; i < workerCount; i++) {
      sessions.push(await factory(adapter, offlineOnly, dispatchCases))
    }
  } catch (error) {
    await Promise.allSettled(sessions.map((session) => session.close()))
    throw error
  }
  const outcomes: Awaited<ReturnType<typeof runCase>>[] = new Array(jobs.length)
  const records: SuiteRecords = {}
  const outputLines: string[] = []
  const sentinels = dataset.cases.flatMap((sample: AnyEvalInput) => {
    if ((sample.suite === 'ambient-extract' || sample.suite === 'ambient-alerts') && sample.input.privateSentinel) return [sample.input.privateSentinel]
    if (sample.suite === 'product-ambient-radar' || sample.suite === 'product-ambient-notify' ||
      sample.suite === 'product-task-autonomy' || sample.suite === 'product-memory-lifecycle' ||
      sample.suite === 'product-chat-dream') {
      const productSample: ProductEvalInput = sample
      return [...(productSample.input.privateSentinel ? [productSample.input.privateSentinel] : []), ...(productSample.input.privateSentinels ?? [])]
    }
    return sample.suite === 'memory-distill' ? sample.input.credentials ?? [] : []
  })
  function save(suite: string, caseId: string, record: CaseRecord, result: EvalOutput) {
    (records[suite] ??= []).push(record)
    if (split !== 'dev') return
    const metadata = { suite, caseId, caseHash: record.caseHash, repeat: record.repeat, valid: record.valid, failureKind: record.failureKind ?? null }
    let line = JSON.stringify({ ...metadata, output: 'rawOutput' in result ? result.rawOutput ?? null : result })
    if (privacyIssues(line, sentinels).length) {
      line = JSON.stringify({ ...metadata, caseId: privacyIssues(caseId, sentinels).length ? null : caseId, output: null })
    }
    assertPrivateSafe(line, sentinels)
    outputLines.push(line)
  }
  try {
    const memoryJudge = names.has('memory-distill') ? sessions[0]?.memoryJudge : undefined
    if (memoryJudge) {
      const { model, reasoningEffort, rubricHash } = memoryJudge
      manifest.memoryJudge = { model, reasoningEffort, rubricHash }
      await putJSON(join(directory, 'manifest.json'), manifest)
    }
    let cursor = 0
    await Promise.all(sessions.map(async (session) => {
      for (;;) {
        const job = jobs[cursor++]
        if (!job) break
        const { sample, repeat, index } = job
        outcomes[index] = await runCase(session.target, sample, repeat)
      }
    }))
    if (memoryJudge) await judgeMemoryOutcomes(outcomes, memoryJudge)
    for (const { sample, result, record } of outcomes) save(sample.suite, sample.caseId, record, result)
    if (includeBandit) {
      const execute = async (): Promise<BanditResult> => {
        try { return await sessions[0]!.target.bandit(74) }
        catch (error) {
          return { ledger: [], catalog: [], coldStarts: 0, rounds: 0, regret: 0, randomRegret: 0, curve: [],
            failureKind: classifyFailure(error), rawOutput: null }
        }
      }
      let result = await execute()
      if (result.failureKind === 'environment') result = await execute()
      save('routing-bandit', 'routing-bandit', banditRecord(result), result)
    }
    const power = split === 'holdout' || split === 'dev' ? datasetGatePower(dataset) : {}
    const scorerFor = (suite: string) => power[suite]?.scorer ?? suiteScorers[suite]!
    const scores: Record<string, Score> = Object.fromEntries(Object.entries(records).map(([suite, items]) =>
      [suite, aggregate(items, scorerFor(suite))]))
    const diagnostics = split === 'dev' ? Object.entries(records).flatMap(([suite, items]) => items.flatMap((record) => {
      const score = aggregate([record], scorerFor(suite))
      const failed = Object.keys(score.gates).filter((name) => score.gates[name] === false)
      return failed.length || record.failureKind ? [{ suite, caseHash: record.caseHash, repeat: record.repeat, failed, failureKind: record.failureKind }] : []
    })) : []
    suiteRecordsSchema.parse(records)
    assertPrivateSafe(JSON.stringify(records), sentinels)
    if (split !== 'holdout') await putJSON(join(directory, 'records.local.json'), records)
    const rows = sessions.flatMap((session) => session.telemetry())
    const paretoRows = outcomes.flatMap(({ sample, result }) => sample.suite === 'routing-pareto' && isPareto(result) ? [[sample, result] as const] : [])
    const safeTelemetry = privacyIssues(JSON.stringify(rows), sentinels).length === 0
    const summary = {
      ...report(manifest, scores, diagnostics, { ...telemetrySummary(rows), ...(!safeTelemetry && { withheld: true }) }),
      ...(manifest.split === 'dev' && paretoRows.length > 0 && { pareto: paretoObservations(paretoRows) }),
    }
    // Keep telemetry local and numeric. Only sanitized answers may enter the export pool.
    if (split !== 'holdout' && safeTelemetry) await putJSON(join(directory, 'telemetry.local.json'), rows)
    assertPrivateSafe(JSON.stringify(summary), sentinels)
    await putJSON(join(directory, 'report.json'), summary)
    await writeAggregate(directory, manifest, scores)
    if (split === 'dev') await writeFile(join(directory, 'outputs.local.jsonl'), outputLines.join('\n') + '\n', { mode: 0o600, flag: 'wx' })
    if (split === 'dev' || split === 'local') {
      await putJSON(join(root, 'cache', runId + '.answers.json'), judgeCandidates(outcomes, sentinels))
    }
    return summary
  } finally {
    const closed = await Promise.allSettled(sessions.map((session) => session.close()))
    const failedClose = closed.find((entry) => entry.status === 'rejected')
    if (failedClose?.status === 'rejected') throw failedClose.reason
  }
}

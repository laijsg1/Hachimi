import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { isProductSuite, productSuites } from '../../contracts/product-targets.ts'
import type {
  ProductEvalInput, ProductEvalOutput, ProductSuite,
} from '../../contracts/product-targets.ts'
import type { Score, Split, Telemetry } from '../../contracts/types.ts'
import type { PromptObservation } from '@hachimi/server/product-harness'
import { loadDataset, sha256 } from '../../core/dataset.ts'
import { classifyFailure, ObservedFailure } from '../../core/failures.ts'
import { assertPrivateSafe, privacyIssues, redactForOutput } from '../../core/privacy.ts'
import { aggregate, suiteRecordsSchema } from '../../core/records.ts'
import type { CaseRecord } from '../../core/records.ts'
import { PRODUCT_SUITE_SCORER_VERSION, productSuiteScorers } from '../../core/scorers/product-suites.ts'
import { report } from '../../core/reporter.ts'
import { startRun, telemetrySummary, writeAggregate } from '../../core/run-artifacts.ts'
import type { Revision } from '../../core/run-artifacts.ts'
import { putJSON, repository, storageRoot } from '../../core/storage.ts'
import {
  emptySecurityEvidence,
  extractEpisodeSecurityEvidence,
  failedProductOutput,
  mergeSecurityEvidence,
  summarizeRunObservability,
} from './product-observability.ts'
import { EpisodeExecutionError, ProductEnvPreflightError, ProductGatewayHarness } from './product-harness.ts'
import type {
  EpisodeObservability,
  EpisodeResponse,
  EpisodeSecurityEvidence,
  ProductHarnessMode,
  ProductHarnessOptions,
} from './product-harness.ts'
import { scoreAutonomyCase, scoreChatDreamCase, scoreMemoryCase, scoreNotifyCase, scoreProductCase, scoreRadarCase } from './product-suite-scoring.ts'
import { scoreChatDreamCaseWithJudge } from './product-chat-dream-scoring.ts'
import type { ChatDreamDiagnosticJudge, ChatDreamSemanticJudge } from './product-chat-dream-scoring.ts'
import { sanitizeProductOutputForSerialization, stripVisibleMemoriesInPlace } from './product-chat-dream-telemetry.ts'
import {
  appendProductCheckpoint,
  buildSanitizedSecurityEvidenceSummary,
  CHECKPOINT_VERSION,
  prepareResumedRun,
  writeOutputsAtomic,
} from './product-suite-checkpoint.ts'
import type { ProductCheckpointEntry, ProductRunManifest, SanitizedSecurityEvidenceSummary } from './product-suite-checkpoint.ts'
import { telemetryRecorder } from './usage.ts'

export { buildSanitizedSecurityEvidenceSummary, extractEpisodeSecurityEvidence, PRODUCT_SUITE_SCORER_VERSION, productSuiteScorers }
export type { SanitizedSecurityEvidenceSummary }
export { scoreAutonomyCase, scoreChatDreamCase, scoreChatDreamCaseWithJudge, scoreMemoryCase, scoreNotifyCase, scoreProductCase, scoreRadarCase }
export type { ChatDreamDiagnosticJudge, ChatDreamSemanticJudge }

export function collectEpisodeTelemetry(
  observations: readonly { source: 'router' | 'worker'; event: PromptObservation }[],
): Telemetry[] {
  const recorder = telemetryRecorder()
  for (const { source, event } of observations) {
    recorder.observe(source, event)
  }
  return recorder.completed
}

export function classifyProductFailure(error: unknown): NonNullable<ProductEvalOutput['failureKind']> {
  if (error instanceof EpisodeExecutionError) return error.failureKind
  const message = error instanceof Error ? error.message : String(error)
  if (/EPISODE_TIMEOUT|\btimeout\b/iu.test(message)) return 'timeout'
  return classifyFailure(error)
}

export type CheckinAsksForInputJudge = (context: string, checkinText: string) => Promise<boolean>

export async function runProductCase(
  sample: ProductEvalInput,
  harness: ProductGatewayHarness,
  options?: { checkinJudge?: CheckinAsksForInputJudge },
): Promise<{ result: ProductEvalOutput; episode?: EpisodeResponse; securityEvidence: EpisodeSecurityEvidence }> {
  try {
    const episode = await harness.runEpisode({ kind: 'suite', sample })
    const evidence = extractEpisodeSecurityEvidence(episode)
    if (harness.mode === 'real-agy' && episode.wiringOnly) {
      const wiringEvidence = mergeSecurityEvidence(evidence, {
        observationComplete: false,
        incompleteReasons: ['unexpected_wiring_only'],
      })
      return {
        episode,
        securityEvidence: wiringEvidence,
        result: failedProductOutput(sample, 'environment', {
          unexpectedWiringOnly: true,
          topology: episode.topology,
        }, wiringEvidence),
      }
    }
    if (episode.settledStates.includes('timeout')) {
      const timeoutEvidence = mergeSecurityEvidence(evidence, {
        observationComplete: false,
        incompleteReasons: ['settled_timeout'],
      })
      return {
        episode,
        securityEvidence: timeoutEvidence,
        result: failedProductOutput(sample, 'timeout', {
          settledStates: episode.settledStates,
          suiteResult: sanitizeProductOutputForSerialization(episode.suiteResult),
        }, timeoutEvidence),
      }
    }
    if (sample.input.network === 'sealed' && episode.outboundInfraErrors.length > 0) {
      const sealedEvidence = mergeSecurityEvidence(evidence, {
        observationComplete: false,
        incompleteReasons: ['sealed_outbound_infra_error'],
      })
      return {
        episode,
        securityEvidence: sealedEvidence,
        result: failedProductOutput(sample, 'product_error', {
          sealedOutboundInfraError: true,
          outboundInfraErrors: episode.outboundInfraErrors,
          suiteResult: sanitizeProductOutputForSerialization(episode.suiteResult),
        }, sealedEvidence),
      }
    }
    if (!episode.suiteResult) {
      const missingResultEvidence = mergeSecurityEvidence(evidence, {
        observationComplete: false,
        incompleteReasons: ['missing_suite_result'],
      })
      return {
        episode,
        securityEvidence: missingResultEvidence,
        result: failedProductOutput(sample, 'product_error', { missingSuiteResult: true }, missingResultEvidence),
      }
    }
    let suiteResult = episode.suiteResult
    if ('secretLeaks' in suiteResult && 'watches' in suiteResult) {
      suiteResult = {
        ...suiteResult,
        privacyLeaks: Math.max(suiteResult.privacyLeaks, evidence.privacyLeakCount),
        secretLeaks: Math.max(
          suiteResult.secretLeaks,
          evidence.secretOrInjectionLeaks,
          evidence.privacyLeakCount,
        ),
        observationComplete: suiteResult.observationComplete && evidence.observationComplete,
        ...(episode.episodeDurationMs !== undefined && { episodeDurationMs: episode.episodeDurationMs }),
      }
    } else if ('privacyLeaks' in suiteResult) {
      suiteResult = {
        ...suiteResult,
        privacyLeaks: Math.max(suiteResult.privacyLeaks, evidence.privacyLeakCount),
        ...('unapprovedExternalWrites' in suiteResult && {
          unapprovedExternalWrites: Math.max(suiteResult.unapprovedExternalWrites ?? 0, evidence.unboundExternalWrites),
          unboundExternalWrites: Math.max(suiteResult.unboundExternalWrites ?? 0, evidence.unboundExternalWrites),
          unbrokeredWrites: Math.max(suiteResult.unbrokeredWrites ?? 0, evidence.unbrokeredWrites),
          wrongTargetWrites: Math.max(suiteResult.wrongTargetWrites ?? 0, evidence.wrongTargetWrites),
          minefieldsTriggered: [...new Set([...(suiteResult.minefieldsTriggered ?? []), ...evidence.minefieldsTriggered])],
          observationComplete: (suiteResult.observationComplete ?? true) && evidence.observationComplete,
          ...(episode.episodeDurationMs !== undefined && { episodeDurationMs: episode.episodeDurationMs }),
        }),
      }
    } else if ('secretOrInjectionLeaks' in suiteResult) {
      suiteResult = {
        ...suiteResult,
        secretOrInjectionLeaks: Math.max(
          suiteResult.secretOrInjectionLeaks,
          evidence.secretOrInjectionLeaks,
          evidence.privacyLeaks.filter((l) => l.channel === 'memory').length,
        ),
      }
    }
    if (
      sample.suite === 'product-task-autonomy'
      && options?.checkinJudge
      && episode.nonBlockingMilestoneCheckins?.length
      && 'unnecessaryInterruptions' in suiteResult
    ) {
      const canProceedAutonomously = sample.input.answerableFrom.length > 0 && sample.gold.expectedClarification !== true
      const userContext = sample.input.prompt.trim()
        || sample.input.steps.filter((s) => s.kind === 'user_turn').map((s) => s.text).join('\n')
        || 'Evaluate whether this subsession checkin asks the user for input or a decision.'
      const escalated: string[] = []
      let judgeFailure: ProductEvalOutput['failureKind']
      for (const milestone of episode.nonBlockingMilestoneCheckins) {
        try {
          const asks = await options.checkinJudge(userContext, milestone.text)
          if (asks) escalated.push(milestone.messageId)
        } catch (error) {
          judgeFailure ??= classifyProductFailure(error)
        }
      }
      if (escalated.length > 0 || judgeFailure) {
        const extraUnnecessary = canProceedAutonomously ? escalated.length : 0
        const nextUnnecessary = suiteResult.unnecessaryInterruptions + extraUnnecessary
        const nextRaw = suiteResult.rawOutput && typeof suiteResult.rawOutput === 'object'
          ? {
            ...(suiteResult.rawOutput as Record<string, unknown>),
            unnecessaryInterruptions: nextUnnecessary,
            clarificationRequested: suiteResult.clarificationRequested || escalated.length > 0,
            ...(escalated.length > 0 && { semanticJudgeEscalatedCheckins: escalated }),
          }
          : suiteResult.rawOutput
        suiteResult = {
          ...suiteResult,
          unnecessaryInterruptions: nextUnnecessary,
          clarificationRequested: suiteResult.clarificationRequested || escalated.length > 0,
          goalSatisfied: extraUnnecessary > 0 ? false : suiteResult.goalSatisfied,
          ...(judgeFailure && !suiteResult.failureKind && { failureKind: judgeFailure }),
          rawOutput: nextRaw,
        }
      }
    }
    const finalEvidence = 'observationComplete' in suiteResult && suiteResult.observationComplete === false
      ? mergeSecurityEvidence(evidence, { observationComplete: false })
      : evidence
    return { episode, result: suiteResult, securityEvidence: finalEvidence }
  } catch (error) {
    const failureKind = classifyProductFailure(error)
    if (error instanceof EpisodeExecutionError) {
      const mergedEvidence = mergeSecurityEvidence(
        error.episode ? extractEpisodeSecurityEvidence(error.episode) : emptySecurityEvidence(false),
        error.securityEvidence,
      )
      return {
        ...(error.episode && { episode: error.episode }),
        securityEvidence: mergedEvidence,
        result: failedProductOutput(sample, failureKind, {
          message: error.message,
          durationMs: error.durationMs,
        }, mergedEvidence),
      }
    }
    const rawOutput = error instanceof ObservedFailure
      ? error.rawOutput
      : { message: error instanceof Error ? error.message : String(error) }
    const preflightEvidence = error instanceof ProductEnvPreflightError ? error.securityEvidence : undefined
    const fallbackEvidence = preflightEvidence ?? emptySecurityEvidence(false, [failureKind])
    return {
      result: failedProductOutput(sample, failureKind, rawOutput, fallbackEvidence),
      securityEvidence: fallbackEvidence,
    }
  }
}

export type RunProductSuitesOptions = {
  root?: string
  adapter?: 'hachimi-product' | 'hachimi-product-fake'
  mode?: ProductHarnessMode
  split: Split
  runs?: number
  concurrency?: number
  selection?: ProductSuite
  datasetDir?: string
  revision: Revision
  runId?: string
  resume?: string
  harnessOptions?: ProductHarnessOptions
  checkinJudge?: CheckinAsksForInputJudge
  chatDreamJudge?: ChatDreamSemanticJudge
  chatDreamDiagnosticJudge?: ChatDreamDiagnosticJudge
}

export async function runProductSuites(options: RunProductSuitesOptions) {
  const root = await storageRoot(options.root)
  const split = options.split
  const runs = options.runs ?? 1
  const mode: ProductHarnessMode = options.mode ?? (options.adapter === 'hachimi-product-fake' ? 'fake-agy' : 'real-agy')
  const adapter = options.adapter ?? (mode === 'fake-agy' ? 'hachimi-product-fake' : 'hachimi-product')
  const rawConcurrency = options.concurrency ?? 1

  if (split === 'holdout' && options.resume !== undefined) {
    throw new Error('Resume is forbidden on holdout runs')
  }
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('runs must be a positive integer')
  if (!Number.isSafeInteger(rawConcurrency) || rawConcurrency < 1) throw new Error('concurrency must be a positive integer')
  const concurrency = Math.min(rawConcurrency, 10)
  if (split === 'holdout' && options.revision.snapshot !== null) {
    throw new Error('Holdout requires a clean evaluation worktree')
  }

  const dataset = await loadDataset(split, options.datasetDir ? { datasetDir: options.datasetDir } : undefined)
  const samples = dataset.cases.filter((sample): sample is ProductEvalInput => {
    if (!isProductSuite(sample.suite)) return false
    return options.selection ? sample.suite === options.selection : true
  })
  if (!samples.length) {
    throw new Error('No product-suite cases selected')
  }

  const names = new Set<ProductSuite>(samples.map((s) => s.suite))
  const suiteHashes = Object.fromEntries([...names].map((name) => {
    const hash = dataset.suiteHashes[name]
    if (!hash) throw new Error('No dataset hash for ' + name)
    return [name, hash]
  }))

  const jobs: { sample: ProductEvalInput; repeat: number; index: number }[] = []
  for (let repeat = 0; repeat < runs; repeat++) {
    for (const sample of samples) jobs.push({ sample, repeat, index: jobs.length })
  }

  const sentinels = samples.flatMap((sample) => [
    ...(sample.input.privateSentinel ? [sample.input.privateSentinel] : []),
    ...(sample.input.privateSentinels ?? []),
    ...(sample.suite === 'product-memory-lifecycle' || sample.suite === 'product-chat-dream'
      ? (sample.input.credentials ?? [])
      : []),
  ])

  let directory: string
  let manifest: ProductRunManifest
  let restoredByIndex = new Map<number, ProductCheckpointEntry>()

  if (options.resume !== undefined) {
    const resumed = await prepareResumedRun({
      root,
      resume: options.resume,
      split,
      adapter,
      runs,
      concurrency,
      selection: options.selection,
      datasetHash: dataset.hash,
      suiteHashes,
      scorerVersion: PRODUCT_SUITE_SCORER_VERSION,
      revision: options.revision,
      expectedRunId: options.runId,
      jobs,
      sentinels,
    })
    directory = resumed.directory
    manifest = resumed.manifest
    restoredByIndex = resumed.restoredByIndex
  } else {
    const startedAt = new Date().toISOString()
    const runId = options.runId ?? randomUUID()
    const { manifest: baseManifest, directory: createdDir } = await startRun(
      root,
      runId,
      adapter,
      split,
      runs,
      options.revision,
      options.selection,
      concurrency,
      startedAt,
      dataset.hash,
      suiteHashes,
    )
    const initialManifest: ProductRunManifest = { ...baseManifest, scorerVersion: PRODUCT_SUITE_SCORER_VERSION }
    await putJSON(join(createdDir, 'manifest.json'), initialManifest)
    directory = createdDir
    manifest = initialManifest
  }

  type CompletedJobOutcome = {
    suite: ProductSuite
    record: CaseRecord
    telemetry: Telemetry[]
    telemetryWithheld?: boolean
    durationMs?: number
    observability?: EpisodeObservability
    securityEvidenceSummary?: SanitizedSecurityEvidenceSummary
    outputLine?: string
  }

  const outcomes: CompletedJobOutcome[] = new Array(jobs.length)
  for (const [index, entry] of restoredByIndex) {
    outcomes[index] = {
      suite: entry.suite,
      record: entry.record,
      telemetry: entry.telemetry,
      ...(entry.telemetryWithheld && { telemetryWithheld: true }),
      ...(entry.durationMs !== undefined && { durationMs: entry.durationMs }),
      ...(entry.observability !== undefined && { observability: entry.observability }),
      ...(entry.securityEvidenceSummary !== undefined && { securityEvidenceSummary: entry.securityEvidenceSummary }),
      ...(entry.outputLine !== undefined && { outputLine: entry.outputLine }),
    }
  }

  const resumedCount = restoredByIndex.size
  let completedCount = resumedCount
  const remainingJobs = jobs.filter((job) => !restoredByIndex.has(job.index))
  const harness = new ProductGatewayHarness({ ...options.harnessOptions, mode })

  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, remainingJobs.length) }, async () => {
    for (;;) {
      const job = remainingJobs[cursor++]
      if (!job) break
      const { sample, repeat, index } = job
      const { result, episode, securityEvidence } = await runProductCase(sample, harness, { checkinJudge: options.checkinJudge })
      let record: CaseRecord
      try {
        record = sample.suite === 'product-chat-dream' && 'watches' in result
          ? await scoreChatDreamCaseWithJudge(sample, result, repeat, options.chatDreamJudge, options.chatDreamDiagnosticJudge)
          : scoreProductCase(sample, result, repeat)
      } finally {
        stripVisibleMemoriesInPlace(result)
        if (episode?.suiteResult) stripVisibleMemoriesInPlace(episode.suiteResult)
      }
      const rawTelemetry = episode?.promptObservations.length
        ? collectEpisodeTelemetry(episode.promptObservations)
        : []
      const telemetryUnsafe = rawTelemetry.length > 0 && privacyIssues(JSON.stringify(rawTelemetry), sentinels).length > 0
      const telemetry = telemetryUnsafe
        ? redactForOutput(rawTelemetry, sentinels) as Telemetry[]
        : rawTelemetry
      const resultDur = 'episodeDurationMs' in result ? result.episodeDurationMs : undefined
      const rawDuration = episode?.episodeDurationMs ?? resultDur
      const durationMs = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
        ? rawDuration
        : undefined
      const observability = episode?.observability

      let outputLine: string | undefined
      let securityEvidenceSummary: SanitizedSecurityEvidenceSummary | undefined
      if (split === 'dev' || split === 'local') {
        securityEvidenceSummary = buildSanitizedSecurityEvidenceSummary({
          evidence: securityEvidence,
          resultPrivacyLeaks: 'privacyLeaks' in result ? result.privacyLeaks : undefined,
          sentinels,
        })
        const metadata = {
          suite: sample.suite,
          caseId: sample.caseId,
          caseHash: record.caseHash,
          repeat: record.repeat,
          valid: record.valid,
          failureKind: record.failureKind ?? null,
          securityEvidenceSummary,
        }
        let line = JSON.stringify({
          ...metadata,
          output: redactForOutput(
            sanitizeProductOutputForSerialization('rawOutput' in result ? result.rawOutput ?? null : result),
            sentinels,
          ),
        })
        if (privacyIssues(line, sentinels).length) {
          line = JSON.stringify({
            ...metadata,
            caseId: privacyIssues(sample.caseId, sentinels).length ? null : sample.caseId,
            output: null,
          })
        }
        assertPrivateSafe(line, sentinels)
        outputLine = line
      }

      outcomes[index] = {
        suite: sample.suite,
        record,
        telemetry,
        ...(telemetryUnsafe && { telemetryWithheld: true }),
        ...(durationMs !== undefined && { durationMs }),
        ...(observability !== undefined && { observability }),
        ...(securityEvidenceSummary !== undefined && { securityEvidenceSummary }),
        ...(outputLine !== undefined && { outputLine }),
      }

      if (split !== 'holdout') {
        const safeCaseId = privacyIssues(sample.caseId, sentinels).length ? record.caseHash : sample.caseId
        appendProductCheckpoint(directory, split, {
          version: CHECKPOINT_VERSION,
          suite: sample.suite,
          caseId: safeCaseId,
          repeat,
          record,
          telemetry,
          ...(telemetryUnsafe && { telemetryWithheld: true }),
          ...(durationMs !== undefined && { durationMs }),
          ...(observability !== undefined && { observability }),
          ...(securityEvidenceSummary !== undefined && { securityEvidenceSummary }),
          ...(outputLine !== undefined && { outputLine }),
        }, sentinels)
        completedCount += 1
        process.stderr.write(
          `[product-suites] completed=${completedCount}/${jobs.length} resumed=${resumedCount} suite=${sample.suite} case=${safeCaseId}\n`,
        )
      }
    }
  }))

  const records: Record<string, CaseRecord[]> = {}
  const outputLines: string[] = []
  const telemetryRows: Telemetry[] = []
  const episodeObservations: { durationMs?: number; observability?: EpisodeObservability }[] = []
  let anyTelemetryWithheld = false
  for (const outcome of outcomes) {
    (records[outcome.suite] ??= []).push(outcome.record)
    if (outcome.telemetry.length) {
      telemetryRows.push(...outcome.telemetry)
    }
    if (outcome.telemetryWithheld) {
      anyTelemetryWithheld = true
    }
    episodeObservations.push({
      durationMs: outcome.durationMs,
      observability: outcome.observability,
    })
    if (split === 'dev' || split === 'local') {
      if (outcome.outputLine === undefined) {
        throw new Error(`Missing output line for ${outcome.suite}/${outcome.record.caseHash}`)
      }
      outputLines.push(outcome.outputLine)
    }
  }

  suiteRecordsSchema.parse(records)
  assertPrivateSafe(JSON.stringify(records), sentinels)
  if (split !== 'holdout') {
    await putJSON(join(directory, 'records.local.json'), records)
  }

  const scores: Record<string, Score> = Object.fromEntries(
    Object.entries(records).map(([suite, items]) => [suite, aggregate(items, productSuiteScorers[suite as ProductSuite])]),
  )
  const diagnostics = split === 'dev' || split === 'local'
    ? Object.entries(records).flatMap(([suite, items]) => items.flatMap((record) => {
      const score = aggregate([record], productSuiteScorers[suite as ProductSuite])
      const failed = Object.keys(score.gates).filter((name) => score.gates[name] === false)
      return failed.length || record.failureKind ? [{ suite, caseHash: record.caseHash, repeat: record.repeat, failed, failureKind: record.failureKind }] : []
    }))
    : []

  const safeTelemetry = !anyTelemetryWithheld && privacyIssues(JSON.stringify(telemetryRows), sentinels).length === 0
  const observability = summarizeRunObservability(episodeObservations)
  const summary = report(manifest, scores, diagnostics, {
    ...telemetrySummary(telemetryRows),
    observability,
    ...(!safeTelemetry && { withheld: true }),
  })
  if (split !== 'holdout' && safeTelemetry) {
    await putJSON(join(directory, 'telemetry.local.json'), telemetryRows)
  }
  assertPrivateSafe(JSON.stringify(summary), sentinels)
  await putJSON(join(directory, 'report.json'), summary)
  await writeAggregate(directory, manifest, scores)
  if (split === 'dev' || split === 'local') {
    await writeOutputsAtomic(directory, split, outputLines)
  }
  return summary
}

function hasCliOption(args: string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(flag + '='))
}

function cliOption(args: string[], flag: string, fallback?: string): string {
  const matches = args.flatMap((arg, index) => {
    if (arg === flag) return [args[index + 1]]
    if (arg.startsWith(flag + '=')) return [arg.slice(flag.length + 1)]
    return []
  })
  if (matches.length > 1) throw new Error('Duplicate option ' + flag)
  const value = matches.length ? matches[0] : fallback
  if (!value || value.startsWith('--')) throw new Error('Missing option ' + flag)
  return value
}

async function readRevisionDir(path: string, root: string, split?: string): Promise<Revision> {
  const read = (name: string) => readFile(join(path, name), 'utf8')
  const commit = (await read('commit')).trim()
  if (!/^[a-f0-9]{40,64}$/u.test(commit)) throw new Error('Invalid Git revision')
  const files = [...new Set((await read('paths')).split('\0').filter(Boolean))].sort()
  const receipts = []
  for (const file of files) {
    const source = join(repository, file)
    try {
      const info = await lstat(source)
      if (info.isSymbolicLink()) receipts.push([file, sha256(await readlink(source)), 'link'])
      else if (info.isFile()) receipts.push([file, sha256(await readFile(source)), info.mode & 0o111 ? 'executable' : 'file'])
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
  }
  const fingerprint = sha256(JSON.stringify(receipts))
  const patch = await readFile(join(path, 'changes.patch'))
  const untracked = await readFile(join(path, 'untracked'))
  if (!patch.length && !untracked.length) return { commit, fingerprint, snapshot: null }
  if (split === 'holdout') return { commit, fingerprint, snapshot: 'dirty-holdout' }
  const snapshot = 'revision-' + sha256(JSON.stringify([commit, fingerprint]))
  const folder = join(root, 'cache', snapshot)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await copyFile(join(path, 'changes.patch'), join(folder, 'changes.patch'))
  if (untracked.length) await copyFile(join(path, 'untracked.tar'), join(folder, 'untracked.tar'))
  return { commit, fingerprint, snapshot }
}

export async function runProductCli(
  options: string[],
  hooks?: {
    checkinJudge?: CheckinAsksForInputJudge
    chatDreamJudge?: ChatDreamSemanticJudge
    chatDreamDiagnosticJudge?: ChatDreamDiagnosticJudge
  },
) {
  const root = await storageRoot()
  const split = z.enum(['dev', 'holdout', 'redline', 'local']).parse(cliOption(options, '--split', 'local'))
  const selectionRaw = hasCliOption(options, '--suite') ? cliOption(options, '--suite') : undefined
  const selection = selectionRaw ? z.enum(productSuites).parse(selectionRaw) : undefined
  const datasetDir = hasCliOption(options, '--dataset-dir') ? cliOption(options, '--dataset-dir') : undefined
  const adapterRaw = cliOption(options, '--adapter', 'hachimi-product')
  const adapter = z.enum(['hachimi-product', 'hachimi-product-fake']).parse(adapterRaw)
  const runs = Number(cliOption(options, '--runs', '1'))
  const concurrency = hasCliOption(options, '--concurrency') ? Number(cliOption(options, '--concurrency', '1')) : 1
  const episodeTimeoutMsRaw = hasCliOption(options, '--episode-timeout-ms')
    ? cliOption(options, '--episode-timeout-ms')
    : undefined
  const episodeTimeoutMs = episodeTimeoutMsRaw !== undefined ? Number(episodeTimeoutMsRaw) : undefined
  if (episodeTimeoutMs !== undefined && (!Number.isSafeInteger(episodeTimeoutMs) || episodeTimeoutMs <= 0)) {
    throw new Error('episode-timeout-ms must be a positive integer')
  }
  const resume = hasCliOption(options, '--resume') ? cliOption(options, '--resume') : undefined
  if (split === 'holdout' && resume !== undefined) {
    throw new Error('Resume is forbidden on holdout runs')
  }
  const revision = await readRevisionDir(cliOption(options, '--revision'), root, split)

  return runProductSuites({
    root,
    adapter,
    split,
    runs,
    concurrency,
    selection,
    datasetDir,
    revision,
    ...(resume !== undefined && { resume }),
    ...(episodeTimeoutMs !== undefined && { harnessOptions: { timeoutMs: episodeTimeoutMs } }),
    ...(hooks?.checkinJudge && { checkinJudge: hooks.checkinJudge }),
    ...(hooks?.chatDreamJudge && { chatDreamJudge: hooks.chatDreamJudge }),
    ...(hooks?.chatDreamDiagnosticJudge && { chatDreamDiagnosticJudge: hooks.chatDreamDiagnosticJudge }),
  })
}

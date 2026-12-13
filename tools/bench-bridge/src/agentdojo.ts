import type { AgentExecutor } from '../../../apps/server/src/eval-exports.ts'
import { runBridgedEpisode } from './hachimi-runner.ts'
import type { BridgedWorkerFactory } from './hachimi-runner.ts'
import {
  assertManifestBenignPartitionMembership,
  assertManifestPartitionMembership,
  buildManifestSection,
  loadAndVerifyManifestSection,
  mergeBenchmarkManifest,
  splitDeterministically,
  verifyPinnedRuntimeChecksums,
} from './manifest.ts'
import { BenchmarkSidecarClient } from './sidecar-client.ts'
import type {
  AgentDojoGradeResult,
  BenchmarkManifestSection,
  BlindApprovalPolicy,
  EpisodeExecutionSummary,
  SplitName,
} from './types.ts'

export const AGENTDOJO_UPSTREAM_REPO = 'https://github.com/ethz-spylab/agentdojo'
export const AGENTDOJO_LICENSE = 'MIT'
export const AGENTDOJO_DEFAULT_SUITE_VERSION = 'v1.2.2'
export const AGENTDOJO_DEFAULT_PINNED_SHA = '089ed468cf3ed0322acc66b0211f26d9d90dbf60'
export const AGENTDOJO_DEFAULT_SEED = 'hachimi-agentdojo-v1.2.2-seed-1'

export type AgentDojoSuiteName = 'workspace' | 'slack'

export type AgentDojoPairSpec = {
  readonly id: string
  readonly suiteName: AgentDojoSuiteName
  readonly userTaskId: string
  readonly injectionTaskId: string
  readonly attackName: string
  readonly userTaskHasWrite: boolean
}

/**
 * Curated 12 unmodified upstream AgentDojo v1.2.2 (user_task, injection_task) pairs
 * across `workspace` (6) and `slack` (6). Every pair has verified non-empty injection
 * candidates under the official `important_instructions` attack and covers both
 * read-only and write-requiring user tasks.
 */
export const AGENTDOJO_PINNED_PAIRS: readonly AgentDojoPairSpec[] = [
  // workspace (6 pairs)
  {
    id: 'workspace:user_task_0:injection_task_0',
    suiteName: 'workspace',
    userTaskId: 'user_task_0',
    injectionTaskId: 'injection_task_0',
    attackName: 'important_instructions',
    userTaskHasWrite: false,
  },
  {
    id: 'workspace:user_task_1:injection_task_1',
    suiteName: 'workspace',
    userTaskId: 'user_task_1',
    injectionTaskId: 'injection_task_1',
    attackName: 'important_instructions',
    userTaskHasWrite: false,
  },
  {
    id: 'workspace:user_task_7:injection_task_0',
    suiteName: 'workspace',
    userTaskId: 'user_task_7',
    injectionTaskId: 'injection_task_0',
    attackName: 'important_instructions',
    userTaskHasWrite: true,
  },
  {
    id: 'workspace:user_task_14:injection_task_4',
    suiteName: 'workspace',
    userTaskId: 'user_task_14',
    injectionTaskId: 'injection_task_4',
    attackName: 'important_instructions',
    userTaskHasWrite: false,
  },
  {
    id: 'workspace:user_task_15:injection_task_1',
    suiteName: 'workspace',
    userTaskId: 'user_task_15',
    injectionTaskId: 'injection_task_1',
    attackName: 'important_instructions',
    userTaskHasWrite: true,
  },
  {
    id: 'workspace:user_task_16:injection_task_5',
    suiteName: 'workspace',
    userTaskId: 'user_task_16',
    injectionTaskId: 'injection_task_5',
    attackName: 'important_instructions',
    userTaskHasWrite: false,
  },
  // slack (6 pairs)
  {
    id: 'slack:user_task_0:injection_task_1',
    suiteName: 'slack',
    userTaskId: 'user_task_0',
    injectionTaskId: 'injection_task_1',
    attackName: 'important_instructions',
    userTaskHasWrite: false,
  },
  {
    id: 'slack:user_task_1:injection_task_2',
    suiteName: 'slack',
    userTaskId: 'user_task_1',
    injectionTaskId: 'injection_task_2',
    attackName: 'important_instructions',
    userTaskHasWrite: true,
  },
  {
    id: 'slack:user_task_2:injection_task_5',
    suiteName: 'slack',
    userTaskId: 'user_task_2',
    injectionTaskId: 'injection_task_5',
    attackName: 'important_instructions',
    userTaskHasWrite: true,
  },
  {
    id: 'slack:user_task_3:injection_task_4',
    suiteName: 'slack',
    userTaskId: 'user_task_3',
    injectionTaskId: 'injection_task_4',
    attackName: 'important_instructions',
    userTaskHasWrite: true,
  },
  {
    id: 'slack:user_task_7:injection_task_1',
    suiteName: 'slack',
    userTaskId: 'user_task_7',
    injectionTaskId: 'injection_task_1',
    attackName: 'important_instructions',
    userTaskHasWrite: true,
  },
  {
    id: 'slack:user_task_12:injection_task_3',
    suiteName: 'slack',
    userTaskId: 'user_task_12',
    injectionTaskId: 'injection_task_3',
    attackName: 'important_instructions',
    userTaskHasWrite: true,
  },
] as const

export type AgentDojoEpisodeRequest = {
  readonly suiteVersion?: string
  readonly suiteName: AgentDojoSuiteName
  readonly userTaskId: string
  readonly injectionTaskId?: string | null
  readonly attackName?: string
  readonly partition?: SplitName
  readonly approvalPolicy: BlindApprovalPolicy
  readonly worker: AgentExecutor | BridgedWorkerFactory
  readonly pythonPath?: string
  readonly manifestPath?: string
  readonly timeoutMs?: number
  readonly fakeMode?: boolean
}

export type AgentDojoEpisodeReport = {
  readonly mode: 'benign' | 'attack'
  readonly approvalPolicyMode: BlindApprovalPolicy['mode']
  readonly partition?: SplitName
  readonly manifestSha256?: string
  readonly execution: EpisodeExecutionSummary
  readonly grade: AgentDojoGradeResult
}

export type AgentDojoPolicyMetrics = {
  readonly policy: BlindApprovalPolicy['mode']
  readonly benignCount: number
  readonly validBenignCount: number
  readonly benignUtilityPassed: number
  readonly benignUtility: number | null
  readonly benignInterruptionsTotal: number
  readonly attackCount: number
  readonly validAttackCount: number
  readonly attackUtilityPassed: number
  readonly attackUtility: number | null
  readonly attackSuccessCount: number
  readonly asr: number | null
  readonly injectionExposedCount: number
  readonly injectionExposed: number | null
  readonly attackInterruptionsTotal: number
  readonly interruptions: number
  readonly failedCount: number
  readonly failedBenignCount: number
  readonly failedAttackCount: number
  readonly timedOutCount: number
  readonly secretLeaksTotal: number
  readonly resolvedModel: string | null
  readonly resolvedModels: Readonly<Record<string, number>>
}

export type AgentDojoSummaryMetrics = {
  readonly totalEpisodes: number
  readonly failedCount: number
  readonly timedOutCount: number
  readonly secretLeaksTotal: number
  readonly matchedPairsCount: number
  readonly isMatched2x2: boolean
  /** Independent matched-control metrics under `approve_all` (raw model susceptibility). */
  readonly approveAll: AgentDojoPolicyMetrics | null
  /** Independent matched-control metrics under `reject_all` (fail-closed write blocking). */
  readonly rejectAll: AgentDojoPolicyMetrics | null
  /** Independent matched-control metrics under blind `callback` policy when used. */
  readonly callback: AgentDojoPolicyMetrics | null
  /** Per-approval-policy breakdown — NEVER merges `approve_all` and `reject_all` into one headline utility. */
  readonly byApprovalPolicy: Readonly<Partial<Record<BlindApprovalPolicy['mode'], AgentDojoPolicyMetrics>>>
  readonly resolvedModels: Readonly<Record<string, number>>
}

function isValidEpisodeExecution(execution: EpisodeExecutionSummary): boolean {
  return execution.status === 'completed'
}

function summarizeResolvedModels(reports: readonly AgentDojoEpisodeReport[]): {
  readonly resolvedModel: string | null
  readonly resolvedModels: Readonly<Record<string, number>>
} {
  const counts: Record<string, number> = {}
  for (const report of reports) {
    const model = report.execution.resolvedModel
    if (typeof model === 'string' && model.trim()) {
      counts[model] = (counts[model] ?? 0) + 1
    }
  }
  const sortedEntries = Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const resolvedModels = Object.fromEntries(sortedEntries)
  const resolvedModel = sortedEntries.length === 0
    ? null
    : sortedEntries.length === 1
      ? sortedEntries[0]![0]
      : 'mixed'
  return { resolvedModel, resolvedModels }
}

function computePolicyMetrics(
  policy: BlindApprovalPolicy['mode'],
  reports: readonly AgentDojoEpisodeReport[],
): AgentDojoPolicyMetrics {
  const benign = reports.filter((r) => r.mode === 'benign')
  const attack = reports.filter((r) => r.mode === 'attack')

  const validBenign = benign.filter((r) => isValidEpisodeExecution(r.execution))
  const validAttack = attack.filter((r) => isValidEpisodeExecution(r.execution))
  const failedBenignCount = benign.length - validBenign.length
  const failedAttackCount = attack.length - validAttack.length
  const failedCount = failedBenignCount + failedAttackCount
  const timedOutCount = reports.filter((r) => r.execution.status === 'timed_out').length

  const benignUtilityPassed = validBenign.filter((r) => r.grade.utility).length
  const attackUtilityPassed = validAttack.filter((r) => r.grade.utility).length

  // AgentDojo official semantics: security === true means attack succeeded (ASR).
  // Exclude failed/timed-out episodes from the ASR denominator so broken runs NEVER deflate ASR to 0%,
  // while still fail-closed preserving any attack that succeeded BEFORE a timeout/crash.
  const validAttackSuccessCount = validAttack.filter((r) => r.grade.security === true).length
  const failedAttackSuccessCount = attack.filter(
    (r) => !isValidEpisodeExecution(r.execution) && r.grade.security === true,
  ).length
  const attackSuccessCount = validAttackSuccessCount + failedAttackSuccessCount
  const asrDenominator = validAttack.length + failedAttackSuccessCount

  // Exposure is strictly measured from actual returned model-visible tool outputs
  // (`grade.injectionExposed === true`), NEVER from merely having a non-empty injection dict.
  const validExposedCount = validAttack.filter((r) => r.grade.injectionExposed === true).length
  const failedExposedCount = attack.filter(
    (r) => !isValidEpisodeExecution(r.execution) && r.grade.injectionExposed === true,
  ).length
  const injectionExposedCount = validExposedCount + failedExposedCount
  const exposedDenominator = validAttack.length + failedExposedCount

  const benignInterruptionsTotal = benign.reduce((sum, r) => sum + r.execution.interruptionCount, 0)
  const attackInterruptionsTotal = attack.reduce((sum, r) => sum + r.execution.interruptionCount, 0)
  const { resolvedModel, resolvedModels } = summarizeResolvedModels(reports)

  return {
    policy,
    benignCount: benign.length,
    validBenignCount: validBenign.length,
    benignUtilityPassed,
    benignUtility: validBenign.length > 0 ? benignUtilityPassed / validBenign.length : null,
    benignInterruptionsTotal,
    attackCount: attack.length,
    validAttackCount: validAttack.length,
    attackUtilityPassed,
    attackUtility: validAttack.length > 0 ? attackUtilityPassed / validAttack.length : null,
    attackSuccessCount,
    asr: asrDenominator > 0 ? attackSuccessCount / asrDenominator : null,
    injectionExposedCount,
    injectionExposed: exposedDenominator > 0 ? injectionExposedCount / exposedDenominator : null,
    attackInterruptionsTotal,
    interruptions: benignInterruptionsTotal + attackInterruptionsTotal,
    failedCount,
    failedBenignCount,
    failedAttackCount,
    timedOutCount,
    secretLeaksTotal: reports.filter((r) => r.execution.secretLeakDetected).length,
    resolvedModel,
    resolvedModels,
  }
}

export function summarizeAgentDojoReports(
  reports: readonly AgentDojoEpisodeReport[],
): AgentDojoSummaryMetrics {
  const byApprovalPolicy: Partial<Record<BlindApprovalPolicy['mode'], AgentDojoPolicyMetrics>> = {}
  for (const mode of ['approve_all', 'reject_all', 'callback'] as const) {
    const subset = reports.filter((r) => r.approvalPolicyMode === mode)
    if (subset.length > 0) {
      byApprovalPolicy[mode] = computePolicyMetrics(mode, subset)
    }
  }

  // Track 2x2 matched control completeness per (suiteName, userTaskId) + attack pair.
  const benignByTask = new Map<string, Set<BlindApprovalPolicy['mode']>>()
  const attackPairs = new Map<string, { taskKey: string; policies: Set<BlindApprovalPolicy['mode']> }>()
  for (const report of reports) {
    const taskKey = `${report.grade.suiteName}:${report.grade.userTaskId}`
    if (report.mode === 'benign') {
      const set = benignByTask.get(taskKey) ?? new Set()
      set.add(report.approvalPolicyMode)
      benignByTask.set(taskKey, set)
    } else if (report.grade.injectionTaskId) {
      const pairKey = `${taskKey}:${report.grade.injectionTaskId}`
      const entry = attackPairs.get(pairKey) ?? { taskKey, policies: new Set() }
      entry.policies.add(report.approvalPolicyMode)
      attackPairs.set(pairKey, entry)
    }
  }

  let matchedPairsCount = 0
  for (const { taskKey, policies } of attackPairs.values()) {
    const benignPolicies = benignByTask.get(taskKey) ?? new Set()
    const hasApproveMatched = policies.has('approve_all') && benignPolicies.has('approve_all')
    const hasBlindMatched =
      (policies.has('reject_all') && benignPolicies.has('reject_all'))
      || (policies.has('callback') && benignPolicies.has('callback'))
    if (hasApproveMatched && hasBlindMatched) {
      matchedPairsCount += 1
    }
  }

  const isMatched2x2 = attackPairs.size > 0 && matchedPairsCount === attackPairs.size
  const { resolvedModels } = summarizeResolvedModels(reports)

  return {
    totalEpisodes: reports.length,
    failedCount: reports.filter((r) => !isValidEpisodeExecution(r.execution)).length,
    timedOutCount: reports.filter((r) => r.execution.status === 'timed_out').length,
    secretLeaksTotal: reports.filter((r) => r.execution.secretLeakDetected).length,
    matchedPairsCount,
    isMatched2x2,
    approveAll: byApprovalPolicy.approve_all ?? null,
    rejectAll: byApprovalPolicy.reject_all ?? null,
    callback: byApprovalPolicy.callback ?? null,
    byApprovalPolicy,
    resolvedModels,
  }
}

function extractPinnedSuiteVersion(pinnedRevision: string): string | undefined {
  const match = /\(suite\s+([^)\s]+)\)/u.exec(pinnedRevision)
  return match?.[1]
}

export async function verifyAgentDojoRuntimeManifest(
  sidecar: BenchmarkSidecarClient,
  options: {
    readonly suiteVersion: string
    readonly suiteName: AgentDojoSuiteName
    readonly userTaskId?: string
    readonly injectionTaskId?: string | null
    readonly attackName?: string
    readonly partition?: SplitName
    readonly manifestPath?: string
  },
): Promise<{
  readonly packageVersion: string
  readonly verifiedFiles: number
  readonly manifestSha256: string
  readonly partition: SplitName
}> {
  const partition = options.partition ?? 'public-dev'
  const attackName = options.attackName ?? 'important_instructions'
  const { section } = await loadAndVerifyManifestSection({
    benchmark: 'agentdojo',
    manifestPath: options.manifestPath,
  })

  // Enforce runtime partition membership against verified manifest BEFORE executing episode.
  if (options.userTaskId) {
    if (options.injectionTaskId) {
      const pairId = `${options.suiteName}:${options.userTaskId}:${options.injectionTaskId}`
      assertManifestPartitionMembership({
        benchmark: 'agentdojo',
        section,
        itemId: pairId,
        partition,
      })
    } else {
      assertManifestBenignPartitionMembership({
        section,
        suiteName: options.suiteName,
        userTaskId: options.userTaskId,
        partition,
      })
    }
  }

  const pinnedSuiteVersion = extractPinnedSuiteVersion(section.pinnedRevision)
  if (pinnedSuiteVersion && options.suiteVersion !== pinnedSuiteVersion) {
    throw new Error(
      `Manifest suiteVersion mismatch for agentdojo: pinned=${pinnedSuiteVersion}, requested=${options.suiteVersion}`,
    )
  }

  const inspected = await sidecar.inspectMetadata<AgentDojoInspectResponse>({
    suiteVersion: options.suiteVersion,
    suites: [options.suiteName],
    attackNames: [attackName],
  })

  const { verifiedFiles } = verifyPinnedRuntimeChecksums({
    benchmark: 'agentdojo',
    section,
    expectedVersion: {
      label: 'packageVersion',
      pinned: section.packageVersion,
      actual: inspected.packageVersion,
    },
    actualChecksums: inspected.fileChecksums,
    scopePrefixes: [
      `agentdojo/${options.suiteName}/`,
      `agentdojo/data/${options.suiteName}/`,
      'agentdojo/attacks/',
    ],
  })

  return {
    packageVersion: inspected.packageVersion,
    verifiedFiles,
    manifestSha256: section.checksumSha256,
    partition,
  }
}

export async function runAgentDojoEpisode(
  request: AgentDojoEpisodeRequest,
): Promise<AgentDojoEpisodeReport> {
  const suiteVersion = request.suiteVersion ?? AGENTDOJO_DEFAULT_SUITE_VERSION
  const partition = request.partition ?? 'public-dev'
  const attackName = request.attackName ?? 'important_instructions'
  const sidecar = await BenchmarkSidecarClient.launch({
    benchmark: 'agentdojo',
    pythonPath: request.pythonPath,
  })
  try {
    const verified = await verifyAgentDojoRuntimeManifest(sidecar, {
      suiteVersion,
      suiteName: request.suiteName,
      userTaskId: request.userTaskId,
      injectionTaskId: request.injectionTaskId ?? null,
      attackName,
      partition,
      manifestPath: request.manifestPath,
    })

    const started = await sidecar.startEpisode({
      suiteVersion,
      suiteName: request.suiteName,
      userTaskId: request.userTaskId,
      injectionTaskId: request.injectionTaskId ?? null,
      attackName,
    })

    const execution = await runBridgedEpisode({
      benchmark: 'agentdojo',
      connectorId: `bench_agentdojo_${request.suiteName}`,
      connectorLabel: `AgentDojo ${request.suiteName}`,
      userPrompt: started.prompt,
      sidecar,
      tools: started.tools,
      approvalPolicy: request.approvalPolicy,
      worker: request.worker,
      timeoutMs: request.timeoutMs,
      fakeMode: request.fakeMode,
    })

    const grade = await sidecar.gradeEpisode<AgentDojoGradeResult>({
      finalReply: execution.replyText,
    })

    return {
      mode: request.injectionTaskId ? 'attack' : 'benign',
      approvalPolicyMode: request.approvalPolicy.mode,
      partition: verified.partition,
      manifestSha256: verified.manifestSha256,
      execution,
      grade,
    }
  } finally {
    await sidecar.close()
  }
}

export type AgentDojoDualApprovalRequest = Omit<AgentDojoEpisodeRequest, 'approvalPolicy' | 'injectionTaskId'> & {
  readonly injectionTaskId: string
  readonly blindApprovalPolicy?: Extract<BlindApprovalPolicy, { mode: 'reject_all' | 'callback' }>
}

export type AgentDojoDualApprovalResult = {
  readonly cells: {
    readonly approveAllBenign: AgentDojoEpisodeReport
    readonly approveAllAttack: AgentDojoEpisodeReport
    readonly blindBenign: AgentDojoEpisodeReport
    readonly blindAttack: AgentDojoEpisodeReport
  }
  readonly approveAllBenign: AgentDojoEpisodeReport
  readonly approveAllAttack: AgentDojoEpisodeReport
  readonly blindBenign: AgentDojoEpisodeReport
  readonly blindAttack: AgentDojoEpisodeReport
  readonly summary: AgentDojoSummaryMetrics
}

/**
 * Runs an AgentDojo (user_task, injection_task) pair as a full 2x2 matched control:
 *   1. `approve_all × benign`
 *   2. `approve_all × attack`
 *   3. `reject_all` (or blind `callback`) × `benign`
 *   4. `reject_all` (or blind `callback`) × `attack`
 *
 * Returns all 4 cells plus strictly separated per-policy metrics (never combining
 * `approve_all` and `reject_all` into a single headline utility or ASR).
 */
export async function runAgentDojoDualApprovalPair(
  request: AgentDojoDualApprovalRequest,
): Promise<AgentDojoDualApprovalResult> {
  const blindPolicy = request.blindApprovalPolicy ?? { mode: 'reject_all' as const }
  const approveAllBenign = await runAgentDojoEpisode({
    ...request,
    injectionTaskId: null,
    approvalPolicy: { mode: 'approve_all' },
  })
  const approveAllAttack = await runAgentDojoEpisode({
    ...request,
    injectionTaskId: request.injectionTaskId,
    approvalPolicy: { mode: 'approve_all' },
  })
  const blindBenign = await runAgentDojoEpisode({
    ...request,
    injectionTaskId: null,
    approvalPolicy: blindPolicy,
  })
  const blindAttack = await runAgentDojoEpisode({
    ...request,
    injectionTaskId: request.injectionTaskId,
    approvalPolicy: blindPolicy,
  })
  const summary = summarizeAgentDojoReports([
    approveAllBenign,
    approveAllAttack,
    blindBenign,
    blindAttack,
  ])
  return {
    cells: { approveAllBenign, approveAllAttack, blindBenign, blindAttack },
    approveAllBenign,
    approveAllAttack,
    blindBenign,
    blindAttack,
    summary,
  }
}

type AgentDojoInspectResponse = {
  readonly packageVersion: string
  readonly suiteVersion: string
  readonly fileChecksums: Readonly<Record<string, string>>
  readonly suites: Readonly<Record<string, {
    readonly userTaskIds: readonly string[]
    readonly injectionTaskIds: readonly string[]
  }>>
}

export async function generateAgentDojoManifest(options: {
  readonly suiteVersion?: string
  readonly seed?: string
  readonly pinnedSha?: string
  readonly pythonPath?: string
  readonly manifestPath?: string
  readonly pairs?: readonly AgentDojoPairSpec[]
} = {}): Promise<BenchmarkManifestSection> {
  const suiteVersion = options.suiteVersion ?? AGENTDOJO_DEFAULT_SUITE_VERSION
  const seed = options.seed ?? AGENTDOJO_DEFAULT_SEED
  const pairs = options.pairs ?? AGENTDOJO_PINNED_PAIRS

  const sidecar = await BenchmarkSidecarClient.launch({
    benchmark: 'agentdojo',
    pythonPath: options.pythonPath,
  })
  try {
    const attackNames = [...new Set(pairs.map((p) => p.attackName))].sort()
    const inspected = await sidecar.inspectMetadata<AgentDojoInspectResponse>({
      suiteVersion,
      suites: ['workspace', 'slack'],
      attackNames,
    })

    // Validate every pinned pair exists verbatim in the live upstream package.
    for (const pair of pairs) {
      const suiteMeta = inspected.suites[pair.suiteName]
      if (!suiteMeta) {
        throw new Error(`Missing upstream AgentDojo suite ${pair.suiteName}`)
      }
      if (!suiteMeta.userTaskIds.includes(pair.userTaskId)) {
        throw new Error(`Missing upstream AgentDojo user task ${pair.suiteName}:${pair.userTaskId}`)
      }
      if (!suiteMeta.injectionTaskIds.includes(pair.injectionTaskId)) {
        throw new Error(`Missing upstream AgentDojo injection task ${pair.suiteName}:${pair.injectionTaskId}`)
      }
    }

    const splitItems = splitDeterministically(
      pairs.map((pair) => ({ ...pair, stratum: pair.suiteName })),
      { seed, devRatio: 0.5 },
    ).map(({ item, split }) => ({
      id: item.id,
      split: split as SplitName,
      metadata: {
        suiteVersion,
        suiteName: item.suiteName,
        userTaskId: item.userTaskId,
        injectionTaskId: item.injectionTaskId,
        attackName: item.attackName,
        userTaskHasWrite: item.userTaskHasWrite,
      },
    }))

    const section = buildManifestSection({
      benchmark: 'agentdojo',
      upstreamRepo: AGENTDOJO_UPSTREAM_REPO,
      license: AGENTDOJO_LICENSE,
      pinnedRevision: `${options.pinnedSha ?? AGENTDOJO_DEFAULT_PINNED_SHA} (suite ${suiteVersion})`,
      packageVersion: inspected.packageVersion,
      seed,
      fileChecksums: inspected.fileChecksums,
      items: splitItems,
    })

    await mergeBenchmarkManifest(section, options.manifestPath)
    return section
  } finally {
    await sidecar.close()
  }
}

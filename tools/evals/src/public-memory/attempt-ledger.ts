import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { dirname } from 'node:path'
import type {
  ConsolidationMode,
  DateShiftMode,
  ProbeReplySource,
  PublicMemoryBenchmark,
  PublicMemoryPartition,
  PublicMemoryRetryPolicy,
  ResourcePressureSnapshot,
  StructuredFailureCause,
} from './types.ts'

export type AttemptPhase = 'started' | 'retrying' | 'completed' | 'failed'

export type RunMetadataLedgerEntry = {
  kind: 'run_metadata'
  timestampIso: string
  benchmark: PublicMemoryBenchmark
  partition: PublicMemoryPartition
  fullPartition: boolean
  consolidationMode: ConsolidationMode
  dateShiftMode: DateShiftMode
  mode: 'real-agy' | 'fake-agy'
  gitCommit: string | null
  manifestSha256: string | null
  concurrency: number
  retryPolicy: PublicMemoryRetryPolicy
  plannedIds: string[]
  canonicalToOpaqueIdMap: Record<string, string>
  resourceSnapshot: ResourcePressureSnapshot
}

export type ExecutionAttemptLedgerEntry = {
  kind: 'unit' | 'consolidate' | 'probe' | 'judge'
  phase: AttemptPhase
  timestampIso: string
  canonicalUnitId: string
  opaqueUnitId: string
  probeId?: string
  round?: number
  attempt: number
  maxAttempts: number
  concurrency: number
  retryPolicy: PublicMemoryRetryPolicy
  elapsedMs?: number
  status?: string
  valid?: boolean
  hadRetries?: boolean
  replySource?: ProbeReplySource
  resolvedModel?: string | null
  resolvedTier?: string | null
  failureCause?: StructuredFailureCause | null
  resourceSnapshot?: ResourcePressureSnapshot
}

export type AttemptLedgerEntry = RunMetadataLedgerEntry | ExecutionAttemptLedgerEntry

export function captureResourcePressureSnapshot(): ResourcePressureSnapshot {
  const load = loadavg()
  return {
    cpus: cpus().length,
    totalMemBytes: totalmem(),
    freeMemBytes: freemem(),
    loadAvg1m: Number.isFinite(load[0]) ? Number(load[0]!.toFixed(3)) : 0,
  }
}

export function normalizeFailureCause(
  error: unknown,
  stage: StructuredFailureCause['stage'] = 'unknown',
): StructuredFailureCause {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    const obj = error as Record<string, unknown>
    return {
      code: String(obj.code),
      detail: typeof obj.detail === 'string'
        ? obj.detail
        : typeof obj.message === 'string'
          ? obj.message
          : null,
      httpStatus: typeof obj.httpStatus === 'number' ? obj.httpStatus : null,
      retryable: typeof obj.retryable === 'boolean' ? obj.retryable : undefined,
      stage: (typeof obj.stage === 'string' ? obj.stage : stage) as StructuredFailureCause['stage'],
      ...(obj.rawCause !== undefined && { rawCause: obj.rawCause }),
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  const httpMatch = /^HTTP_(\d{3})\b/u.exec(message)
  if (httpMatch) {
    const httpStatus = Number(httpMatch[1])
    let rawCause: unknown
    const jsonStart = message.indexOf('{')
    if (jsonStart !== -1) {
      try {
        rawCause = JSON.parse(message.slice(jsonStart))
      } catch {
        // Not valid JSON payload
      }
    }
    const causeObj = rawCause && typeof rawCause === 'object' ? (rawCause as Record<string, unknown>) : undefined
    const innerCode = typeof causeObj?.causeCode === 'string'
      ? causeObj.causeCode
      : typeof causeObj?.code === 'string'
        ? causeObj.code
        : typeof causeObj?.diagnosticCode === 'string'
          ? causeObj.diagnosticCode
          : null
    return {
      code: innerCode ? `http_${httpStatus}:${innerCode}` : `http_${httpStatus}`,
      detail: message,
      httpStatus,
      retryable: httpStatus === 503 || httpStatus === 429,
      stage,
      ...(rawCause !== undefined && { rawCause }),
    }
  }
  if (/timeout|aborted|CONSOLIDATE_STEP_TIMEOUT|TimeoutError/iu.test(message)) {
    return {
      code: 'timeout',
      detail: message,
      httpStatus: null,
      retryable: false,
      stage,
    }
  }
  return {
    code: 'unknown',
    detail: message,
    httpStatus: null,
    retryable: false,
    stage,
  }
}

/**
 * Append-only durable JSONL attempt ledger.
 * Every record is flushed directly to disk (`appendFile`) so a mid-run crash leaves
 * every `run_metadata` and `started` record intact and auditable.
 */
export class AttemptLedgerWriter {
  readonly filePath: string | null
  readonly entries: AttemptLedgerEntry[] = []
  private dirPrepared = false
  private writeChain: Promise<void> = Promise.resolve()

  constructor(filePath: string | null = null) {
    this.filePath = filePath
  }

  append(entry: AttemptLedgerEntry): Promise<void> {
    this.entries.push(entry)
    if (!this.filePath) return Promise.resolve()
    const line = JSON.stringify(entry) + '\n'
    const target = this.filePath
    const next = this.writeChain.then(async () => {
      if (!this.dirPrepared) {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        this.dirPrepared = true
      }
      await appendFile(target, line, { encoding: 'utf8', mode: 0o600 })
    })
    this.writeChain = next.catch(() => undefined)
    return next
  }

  async flush(): Promise<void> {
    await this.writeChain
  }
}

export async function readAttemptLedger(filePath: string): Promise<{
  entries: AttemptLedgerEntry[]
  corruptedLineNumbers: number[]
}> {
  const raw = await readFile(filePath, 'utf8')
  const entries: AttemptLedgerEntry[] = []
  const corruptedLineNumbers: number[] = []
  const lines = raw.split(/\r?\n/u)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line) continue
    try {
      entries.push(JSON.parse(line) as AttemptLedgerEntry)
    } catch {
      corruptedLineNumbers.push(i + 1)
    }
  }
  return { entries, corruptedLineNumbers }
}

export type AttemptLedgerSummary = {
  plannedIds: string[]
  attemptedIds: string[]
  unattemptedIds: string[]
  orphanedStartedIds: string[]
  unexpectedIds: string[]
  plannedUnitCount: number
  attemptedUnitCount: number
  firstAttemptValidUnitCount: number
  eventualValidUnitCount: number
  firstAttemptReliability: number | null
  eventualReliability: number | null
  plannedProbeCount: number
  attemptedProbeCount: number
  firstAttemptValidProbeCount: number
  eventualValidProbeCount: number
  firstAttemptProbeReliability: number | null
  eventualProbeReliability: number | null
  unitRetryCount: number
  consolidateRetryCount: number
  probeRetryCount: number
  failureCauseCounts: Record<string, number>
  resolvedModelCounts: Record<string, number>
  accountingComplete: boolean
}

export function summarizeAttemptLedger(
  entries: readonly AttemptLedgerEntry[],
  explicitPlannedIds?: readonly string[],
  options: { plannedProbeCount?: number } = {},
): AttemptLedgerSummary {
  const metaEntry = entries.find((e): e is RunMetadataLedgerEntry => e.kind === 'run_metadata')
  const plannedIds = [...(explicitPlannedIds ?? metaEntry?.plannedIds ?? [])]
  const plannedSet = new Set(plannedIds)

  const unitEntries = entries.filter((e): e is ExecutionAttemptLedgerEntry => e.kind === 'unit')
  const consolidateEntries = entries.filter((e): e is ExecutionAttemptLedgerEntry => e.kind === 'consolidate')
  const probeEntries = entries.filter((e): e is ExecutionAttemptLedgerEntry => e.kind === 'probe')

  const attemptedSet = new Set<string>()
  const unexpectedSet = new Set<string>()

  // Track per-unit attempts and nested retries during attempt 1
  const unitStartedAttempts = new Map<string, Set<number>>()
  const unitOutcomeByAttempt = new Map<string, Map<number, ExecutionAttemptLedgerEntry>>()
  const unitNestedRetryOnAttempt1 = new Set<string>()

  for (const entry of consolidateEntries) {
    if (entry.phase === 'retrying' || entry.attempt > 1) {
      unitNestedRetryOnAttempt1.add(entry.canonicalUnitId)
    }
  }

  for (const entry of probeEntries) {
    if (entry.phase === 'retrying' || entry.attempt > 1) {
      unitNestedRetryOnAttempt1.add(entry.canonicalUnitId)
    }
  }

  for (const entry of unitEntries) {
    const id = entry.canonicalUnitId
    if (!plannedSet.has(id)) {
      unexpectedSet.add(id)
    }
    if (entry.phase === 'started') {
      attemptedSet.add(id)
      const set = unitStartedAttempts.get(id) ?? new Set<number>()
      set.add(entry.attempt)
      unitStartedAttempts.set(id, set)
    } else if (entry.phase === 'retrying' || entry.phase === 'completed' || entry.phase === 'failed') {
      attemptedSet.add(id)
      const map = unitOutcomeByAttempt.get(id) ?? new Map<number, ExecutionAttemptLedgerEntry>()
      map.set(entry.attempt, entry)
      unitOutcomeByAttempt.set(id, map)
    }
  }

  const attemptedIds = plannedIds.filter((id) => attemptedSet.has(id))
  const unattemptedIds = plannedIds.filter((id) => !attemptedSet.has(id))
  const orphanedStartedIds: string[] = []
  let firstAttemptValidUnitCount = 0
  let eventualValidUnitCount = 0

  for (const id of plannedIds) {
    const started = unitStartedAttempts.get(id)
    const outcomes = unitOutcomeByAttempt.get(id)
    if (started && started.size > 0) {
      let orphaned = false
      for (const att of started) {
        if (!outcomes?.has(att)) {
          orphaned = true
          break
        }
      }
      if (!orphaned && outcomes && outcomes.size > 0) {
        const highestAttempt = Math.max(...started)
        const highestOutcome = outcomes.get(highestAttempt)
        if (!highestOutcome || (highestOutcome.phase !== 'completed' && highestOutcome.phase !== 'failed')) {
          orphaned = true
        }
      }
      if (orphaned) {
        orphanedStartedIds.push(id)
      }
    }
    if (!outcomes || outcomes.size === 0) continue

    const att1 = outcomes.get(1)
    const att1Valid = Boolean(
      att1
      && att1.phase === 'completed'
      && (att1.valid === true || att1.status === 'valid')
      && !att1.hadRetries
      && !unitNestedRetryOnAttempt1.has(id),
    )
    if (att1Valid) {
      firstAttemptValidUnitCount += 1
    }

    const maxAttempt = Math.max(...outcomes.keys())
    const finalEntry = outcomes.get(maxAttempt)
    const eventualValid = Boolean(
      finalEntry
      && finalEntry.phase === 'completed'
      && (finalEntry.valid === true || finalEntry.status === 'valid'),
    )
    if (eventualValid) {
      eventualValidUnitCount += 1
    }
  }

  // Probe-level reliability
  const probeKey = (e: ExecutionAttemptLedgerEntry) => `${e.canonicalUnitId}::${e.probeId ?? ''}`
  const probeOutcomeByAttempt = new Map<string, Map<number, ExecutionAttemptLedgerEntry>>()
  const probeAttemptedKeys = new Set<string>()
  for (const entry of probeEntries) {
    const key = probeKey(entry)
    probeAttemptedKeys.add(key)
    if (entry.phase === 'retrying' || entry.phase === 'completed' || entry.phase === 'failed') {
      const map = probeOutcomeByAttempt.get(key) ?? new Map<number, ExecutionAttemptLedgerEntry>()
      map.set(entry.attempt, entry)
      probeOutcomeByAttempt.set(key, map)
    }
  }

  let firstAttemptValidProbeCount = 0
  let eventualValidProbeCount = 0
  for (const [, outcomes] of probeOutcomeByAttempt) {
    const att1 = outcomes.get(1)
    if (att1 && att1.phase === 'completed' && (att1.valid === true || att1.status === 'idle' || att1.status === 'valid')) {
      firstAttemptValidProbeCount += 1
    }
    const maxAttempt = Math.max(...outcomes.keys())
    const finalEntry = outcomes.get(maxAttempt)
    if (finalEntry && finalEntry.phase === 'completed' && (finalEntry.valid === true || finalEntry.status === 'idle' || finalEntry.status === 'valid')) {
      eventualValidProbeCount += 1
    }
  }

  const unitRetryCount = unitEntries.filter((e) => e.phase === 'retrying').length
  const consolidateRetryCount = consolidateEntries.filter((e) => e.phase === 'retrying').length
  const probeRetryCount = probeEntries.filter((e) => e.phase === 'retrying').length

  const failureCauseCounts: Record<string, number> = {}
  const resolvedModelCounts: Record<string, number> = {}
  for (const entry of entries) {
    if (entry.kind === 'run_metadata') continue
    if (entry.failureCause?.code) {
      failureCauseCounts[entry.failureCause.code] = (failureCauseCounts[entry.failureCause.code] ?? 0) + 1
    }
    if (entry.phase === 'completed' || entry.phase === 'failed') {
      if (entry.resolvedModel || entry.resolvedTier) {
        const label = `${entry.resolvedModel ?? 'unknown'}@${entry.resolvedTier ?? 'unknown'}`
        resolvedModelCounts[label] = (resolvedModelCounts[label] ?? 0) + 1
      }
    }
  }

  const plannedUnitCount = plannedIds.length
  const plannedProbeCount = options.plannedProbeCount ?? probeAttemptedKeys.size
  const accountingComplete =
    plannedUnitCount > 0
    && unattemptedIds.length === 0
    && orphanedStartedIds.length === 0
    && unexpectedSet.size === 0

  return {
    plannedIds,
    attemptedIds,
    unattemptedIds,
    orphanedStartedIds,
    unexpectedIds: [...unexpectedSet],
    plannedUnitCount,
    attemptedUnitCount: attemptedIds.length,
    firstAttemptValidUnitCount,
    eventualValidUnitCount,
    firstAttemptReliability: plannedUnitCount > 0 ? firstAttemptValidUnitCount / plannedUnitCount : null,
    eventualReliability: plannedUnitCount > 0 ? eventualValidUnitCount / plannedUnitCount : null,
    plannedProbeCount,
    attemptedProbeCount: probeAttemptedKeys.size,
    firstAttemptValidProbeCount,
    eventualValidProbeCount,
    firstAttemptProbeReliability: plannedProbeCount > 0 ? firstAttemptValidProbeCount / plannedProbeCount : null,
    eventualProbeReliability: plannedProbeCount > 0 ? eventualValidProbeCount / plannedProbeCount : null,
    unitRetryCount,
    consolidateRetryCount,
    probeRetryCount,
    failureCauseCounts,
    resolvedModelCounts,
    accountingComplete,
  }
}

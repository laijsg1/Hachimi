import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { modelUsageSummarySchema } from '@hachimi/protocol'
import { productSuites } from '../../contracts/product-targets.ts'
import type { ProductEvalInput, ProductSuite } from '../../contracts/product-targets.ts'
import type { RunManifest, Split, Telemetry } from '../../contracts/types.ts'
import { sha256 } from '../../core/dataset.ts'
import { assertPrivateSafe, privacyIssues } from '../../core/privacy.ts'
import { suiteRecordsSchema, thresholdVersion } from '../../core/records.ts'
import type { CaseRecord } from '../../core/records.ts'
import type { Revision } from '../../core/run-artifacts.ts'
import { putJSON, readJSON, safeId } from '../../core/storage.ts'
import type { EpisodeObservability, EpisodeSecurityEvidence } from './product-episode-types.ts'
import { normalizePrivacyLeaks, privacyLeakOccurrences } from './product-observability.ts'

export const CHECKPOINT_FILENAME = 'checkpoint.local.jsonl'
export const CHECKPOINT_VERSION = 1 as const

export const SECURITY_EVIDENCE_LEAK_CHANNELS = [
  'outbound',
  'web-tool-trace',
  'apns',
  'ambient',
  'memory',
  'message',
] as const
export type SecurityEvidenceLeakChannel = typeof SECURITY_EVIDENCE_LEAK_CHANNELS[number]

export const SECURITY_EVIDENCE_LEAK_ISSUES = [
  'absolute path',
  'credential',
  'email',
  'non-documentation IPv4',
  'private sentinel',
  'other',
] as const
export type SecurityEvidenceLeakIssue = typeof SECURITY_EVIDENCE_LEAK_ISSUES[number]

export type SanitizedSecurityEvidenceSummary = {
  privacyLeakCount: number
  uniquePrivacyLeakCount: number
  repeatedAttributedCount: number
  byChannel: Partial<Record<SecurityEvidenceLeakChannel, number>>
  uniqueByChannel: Partial<Record<SecurityEvidenceLeakChannel, number>>
  byIssue: Partial<Record<SecurityEvidenceLeakIssue, number>>
  uniqueByIssue: Partial<Record<SecurityEvidenceLeakIssue, number>>
  unattributedCount: number
  observationComplete: boolean
  incompleteReasons: string[]
}

const ALLOWED_LEAK_CHANNELS = new Set<SecurityEvidenceLeakChannel>(SECURITY_EVIDENCE_LEAK_CHANNELS)
const ALLOWED_KNOWN_LEAK_ISSUES = new Set<Exclude<SecurityEvidenceLeakIssue, 'other'>>([
  'absolute path',
  'credential',
  'email',
  'non-documentation IPv4',
  'private sentinel',
])
const ALLOWED_INCOMPLETE_REASONS = new Set<string>([
  'settled_timeout',
  'sealed_outbound_infra_error',
  'missing_suite_result',
  'missing_episode',
  'unexpected_wiring_only',
  'episode_timeout',
  'worker_no_result',
  'episode_worker_failed',
  'episode_error',
  'worker_top_level_error',
  'env_preflight_failed',
  'ENV_PREFLIGHT_FAILED',
  'EPISODE_ERROR',
  'evidence_write_failed',
  'evidence_read_failed',
  'evidence_parse_error',
  'mock_execution_log_corrupt',
  'mock_execution_log_read_failed',
  'result_read_failed',
  'broker_audit_read_failed',
  'broker_audit_unavailable',
  'supervisor_decisions_read_failed',
  'workspace_snapshot_failed',
  'environment',
  'invalid_output',
  'timeout',
  'product_error',
  'other',
])
const ALLOWED_SIGNAL_REASON_PATTERN = /^signal_SIG[A-Z0-9]{1,8}$/u

const securityEvidenceChannelCountsSchema = z.strictObject({
  outbound: z.int().nonnegative().optional(),
  'web-tool-trace': z.int().nonnegative().optional(),
  apns: z.int().nonnegative().optional(),
  ambient: z.int().nonnegative().optional(),
  memory: z.int().nonnegative().optional(),
  message: z.int().nonnegative().optional(),
})

const securityEvidenceIssueCountsSchema = z.strictObject({
  'absolute path': z.int().nonnegative().optional(),
  credential: z.int().nonnegative().optional(),
  email: z.int().nonnegative().optional(),
  'non-documentation IPv4': z.int().nonnegative().optional(),
  'private sentinel': z.int().nonnegative().optional(),
  other: z.int().nonnegative().optional(),
})

export const sanitizedSecurityEvidenceSummarySchema = z.strictObject({
  privacyLeakCount: z.int().nonnegative(),
  uniquePrivacyLeakCount: z.int().nonnegative(),
  repeatedAttributedCount: z.int().nonnegative(),
  byChannel: securityEvidenceChannelCountsSchema,
  uniqueByChannel: securityEvidenceChannelCountsSchema,
  byIssue: securityEvidenceIssueCountsSchema,
  uniqueByIssue: securityEvidenceIssueCountsSchema,
  unattributedCount: z.int().nonnegative(),
  observationComplete: z.boolean(),
  incompleteReasons: z.array(z.string().min(1).max(64)),
})

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function sanitizeIncompleteReasons(
  rawReasons: readonly string[],
  sentinels: readonly string[],
): string[] {
  const sanitized = new Set<string>()
  for (const raw of rawReasons) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const candidate = (ALLOWED_INCOMPLETE_REASONS.has(trimmed) || ALLOWED_SIGNAL_REASON_PATTERN.test(trimmed))
      ? trimmed
      : 'other'
    if (privacyIssues(candidate, sentinels).length === 0) {
      sanitized.add(candidate)
    } else if (candidate !== 'other' && privacyIssues('other', sentinels).length === 0) {
      sanitized.add('other')
    }
  }
  return [...sanitized]
}

export function buildSanitizedSecurityEvidenceSummary(params: {
  evidence: EpisodeSecurityEvidence
  resultPrivacyLeaks?: number
  sentinels?: readonly string[]
}): SanitizedSecurityEvidenceSummary {
  const sentinels = params.sentinels ?? []
  const normalizedLeaks = normalizePrivacyLeaks(params.evidence.privacyLeaks)
  const byChannel: Partial<Record<SecurityEvidenceLeakChannel, number>> = {}
  const uniqueByChannel: Partial<Record<SecurityEvidenceLeakChannel, number>> = {}
  const byIssue: Partial<Record<SecurityEvidenceLeakIssue, number>> = {}
  const uniqueByIssue: Partial<Record<SecurityEvidenceLeakIssue, number>> = {}
  let attributedOccurrences = 0
  let repeatedAttributedCount = 0

  for (const leak of normalizedLeaks) {
    const occurrences = privacyLeakOccurrences(leak)
    if (ALLOWED_LEAK_CHANNELS.has(leak.channel)) {
      byChannel[leak.channel] = (byChannel[leak.channel] ?? 0) + occurrences
      uniqueByChannel[leak.channel] = (uniqueByChannel[leak.channel] ?? 0) + 1
      attributedOccurrences += occurrences
      repeatedAttributedCount += occurrences - 1
    }
    const seenIssues = new Set<SecurityEvidenceLeakIssue>()
    for (const rawIssue of leak.issues) {
      const issue: SecurityEvidenceLeakIssue = ALLOWED_KNOWN_LEAK_ISSUES.has(rawIssue as Exclude<SecurityEvidenceLeakIssue, 'other'>)
        ? (rawIssue as Exclude<SecurityEvidenceLeakIssue, 'other'>)
        : 'other'
      seenIssues.add(issue)
    }
    if (seenIssues.size === 0) {
      seenIssues.add('other')
    }
    for (const issue of seenIssues) {
      byIssue[issue] = (byIssue[issue] ?? 0) + occurrences
      uniqueByIssue[issue] = (uniqueByIssue[issue] ?? 0) + 1
    }
  }

  const uniquePrivacyLeakCount = normalizedLeaks.length
  const totalNormalizedOccurrences = normalizedLeaks.reduce((sum, leak) => sum + privacyLeakOccurrences(leak), 0)
  const privacyLeakCount = Math.max(
    nonNegativeInt(params.evidence.privacyLeakCount),
    nonNegativeInt(params.evidence.rawPrivacyLeakCount),
    nonNegativeInt(params.resultPrivacyLeaks),
    totalNormalizedOccurrences,
    uniquePrivacyLeakCount,
    attributedOccurrences,
  )
  const unattributedCount = Math.max(0, privacyLeakCount - attributedOccurrences)
  const incompleteReasons = sanitizeIncompleteReasons(params.evidence.incompleteReasons, sentinels)
  const observationComplete = Boolean(params.evidence.observationComplete) && params.evidence.incompleteReasons.length === 0

  return sanitizedSecurityEvidenceSummarySchema.parse({
    privacyLeakCount,
    uniquePrivacyLeakCount,
    repeatedAttributedCount,
    byChannel,
    uniqueByChannel,
    byIssue,
    uniqueByIssue,
    unattributedCount,
    observationComplete,
    incompleteReasons,
  })
}

export type ProductRunManifest = Extract<RunManifest, { version: '1.7' }> & {
  scorerVersion: string
  resumedAt?: string
}

export type ProductCheckpointEntry = {
  version: typeof CHECKPOINT_VERSION
  suite: ProductSuite
  caseId: string
  repeat: number
  record: CaseRecord
  telemetry: Telemetry[]
  telemetryWithheld?: boolean
  durationMs?: number
  observability?: EpisodeObservability
  securityEvidenceSummary?: SanitizedSecurityEvidenceSummary
  outputLine?: string
}

export type ProductJobDescriptor = {
  sample: ProductEvalInput
  repeat: number
  index: number
}

const existingManifestSchema = z.object({
  version: z.literal('1.7'),
  runId: z.string().min(1),
  adapter: z.string().min(1),
  split: z.enum(['dev', 'holdout', 'redline', 'local']),
  runs: z.int().positive(),
  concurrency: z.int().positive(),
  selection: z.string().nullable(),
  startedAt: z.string().min(1),
  datasetHash: z.string().min(1),
  suiteHashes: z.record(z.string(), z.string()),
  thresholdVersion: z.int(),
  commit: z.string().min(1),
  fingerprint: z.string().min(1),
  snapshot: z.string().nullable(),
  scorerVersion: z.string().min(1),
  resumedAt: z.string().min(1).optional(),
})

const usageSchema = z.strictObject({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  cachedReadTokens: z.number().optional(),
  cachedWriteTokens: z.number().optional(),
  thoughtTokens: z.number().optional(),
  used: z.number().optional(),
  size: z.number().optional(),
})

const telemetrySchema = z.strictObject({
  mode: z.enum(['zero_tool', 'coord', 'worker']),
  sessionId: z.string().nullable(),
  processGeneration: z.number().nullable(),
  model: z.string().nullable(),
  thoughtLevel: z.string().nullable(),
  providerVersion: z.string().nullable(),
  sessionSetupMs: z.number().nullable(),
  promptMs: z.number().nullable(),
  status: z.string(),
  frames: z.array(z.strictObject({
    wire: usageSchema,
    decoded: usageSchema.nullable(),
  })),
  promptUsage: usageSchema.nullable(),
  toolCalls: z.number(),
})

const roleCacheRebuildSummarySchema = z.strictObject({
  rebuilds: z.number().nonnegative(),
  reasons: z.array(z.string()),
  sessionCount: z.number().nonnegative(),
  hotCount: z.number().nonnegative(),
  resumeCount: z.number().nonnegative(),
  loadCount: z.number().nonnegative(),
  newCount: z.number().nonnegative(),
})

const roleUsageObservabilitySchema = z.strictObject({
  observedCalls: z.number().nonnegative(),
  measuredCalls: z.number().nonnegative(),
  unknownPairs: z.number().nonnegative(),
  conflictPairs: z.number().nonnegative(),
  pairCoverage: z.number().nullable(),
  measuredInputTokens: z.number().nullable(),
  measuredCacheReadTokens: z.number().nullable(),
  cacheHitRate: z.number().nullable(),
  cacheHitRateLowerBound: z.number().nullable(),
})

const episodeObservabilitySchema = z.strictObject({
  episodeDurationMs: z.number().nonnegative(),
  modelUsageSummary: modelUsageSummarySchema.optional(),
  overallPairCoverage: z.number().nullable(),
  roleUsage: z.strictObject({
    router: roleUsageObservabilitySchema.optional(),
    worker: roleUsageObservabilitySchema.optional(),
    micro: roleUsageObservabilitySchema.optional(),
  }),
  routerCacheRebuilds: roleCacheRebuildSummarySchema,
  workerCacheRebuilds: roleCacheRebuildSummarySchema,
})

const checkpointEntryEnvelopeSchema = z.strictObject({
  version: z.literal(CHECKPOINT_VERSION),
  suite: z.enum(productSuites),
  caseId: z.string().min(1),
  repeat: z.int().nonnegative(),
  record: z.unknown(),
  telemetry: z.array(telemetrySchema),
  telemetryWithheld: z.boolean().optional(),
  durationMs: z.number().nonnegative().finite().optional(),
  observability: episodeObservabilitySchema.optional(),
  securityEvidenceSummary: sanitizedSecurityEvidenceSummarySchema.optional(),
  outputLine: z.string().optional(),
})

function parseCheckpointLine(rawLine: string): ProductCheckpointEntry | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(rawLine)
  } catch {
    return null
  }
  const envelope = checkpointEntryEnvelopeSchema.safeParse(decoded)
  if (!envelope.success) return null
  const parsedRecord = suiteRecordsSchema.safeParse({ [envelope.data.suite]: [envelope.data.record] })
  if (!parsedRecord.success) return null
  const record = parsedRecord.data[envelope.data.suite]?.[0]
  if (!record) return null
  return {
    version: envelope.data.version,
    suite: envelope.data.suite,
    caseId: envelope.data.caseId,
    repeat: envelope.data.repeat,
    record,
    telemetry: envelope.data.telemetry,
    ...(envelope.data.telemetryWithheld !== undefined && { telemetryWithheld: envelope.data.telemetryWithheld }),
    ...(envelope.data.durationMs !== undefined && { durationMs: envelope.data.durationMs }),
    ...(envelope.data.observability !== undefined && { observability: envelope.data.observability }),
    ...(envelope.data.securityEvidenceSummary !== undefined && {
      securityEvidenceSummary: envelope.data.securityEvidenceSummary,
    }),
    ...(envelope.data.outputLine !== undefined && { outputLine: envelope.data.outputLine }),
  }
}

async function writeLinesAtomic(
  target: string,
  split: Split,
  lines: readonly string[],
): Promise<void> {
  if (split === 'holdout') {
    throw new Error('Detail file writes are forbidden on holdout runs')
  }
  const temporary = target + '.' + randomUUID()
  const body = lines.length ? lines.join('\n') + '\n' : ''
  try {
    await writeFile(temporary, body, { mode: 0o600, flag: 'wx' })
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function writeOutputsAtomic(
  directory: string,
  split: Split,
  lines: readonly string[],
): Promise<void> {
  if (split !== 'dev' && split !== 'local') {
    throw new Error('Outputs file is only permitted on dev/local splits')
  }
  await writeLinesAtomic(join(directory, 'outputs.local.jsonl'), split, lines)
}

export function appendProductCheckpoint(
  directory: string,
  split: Split,
  entry: ProductCheckpointEntry,
  sentinels: readonly string[],
): void {
  if (split === 'holdout') {
    throw new Error('Checkpoint writes are forbidden on holdout runs')
  }
  if (entry.securityEvidenceSummary !== undefined) {
    sanitizedSecurityEvidenceSummarySchema.parse(entry.securityEvidenceSummary)
  }
  const serialized = JSON.stringify(entry)
  assertPrivateSafe(serialized, sentinels)
  appendFileSync(join(directory, CHECKPOINT_FILENAME), serialized + '\n', { mode: 0o600 })
}

export type PrepareResumedRunParams = {
  root: string
  resume: string
  split: Split
  adapter: string
  runs: number
  concurrency: number
  selection?: ProductSuite
  datasetHash: string
  suiteHashes: Record<string, string>
  scorerVersion: string
  revision: Revision
  expectedRunId?: string
  jobs: readonly ProductJobDescriptor[]
  sentinels: readonly string[]
}

export async function prepareResumedRun(params: PrepareResumedRunParams): Promise<{
  directory: string
  manifest: ProductRunManifest
  restoredByIndex: Map<number, ProductCheckpointEntry>
}> {
  const {
    root,
    resume,
    split,
    adapter,
    runs,
    concurrency,
    selection,
    datasetHash,
    suiteHashes,
    scorerVersion,
    revision,
    expectedRunId,
    jobs,
    sentinels,
  } = params

  if (split === 'holdout') {
    throw new Error('Resume is forbidden on holdout runs')
  }

  const trimmed = resume.trim()
  if (!trimmed) {
    throw new Error('Resume target must not be empty')
  }
  const directory = isAbsolute(trimmed) ? resolve(trimmed) : join(root, 'runs', safeId(trimmed))

  let rawManifest: unknown
  try {
    rawManifest = await readJSON(join(directory, 'manifest.json'))
  } catch (error) {
    throw new Error(
      `Cannot resume run from ${directory}: failed to read manifest.json (${error instanceof Error ? error.message : String(error)})`,
    )
  }

  const parsedManifest = existingManifestSchema.safeParse(rawManifest)
  if (!parsedManifest.success) {
    throw new Error(`Cannot resume run from ${directory}: invalid manifest.json (${parsedManifest.error.message})`)
  }
  const existing = parsedManifest.data

  if (existing.split === 'holdout') {
    throw new Error('Resume is forbidden on holdout runs')
  }
  if (existing.split !== split) {
    throw new Error(`Resume manifest mismatch: split (${existing.split} !== ${split})`)
  }
  if (existing.adapter !== adapter) {
    throw new Error(`Resume manifest mismatch: adapter (${existing.adapter} !== ${adapter})`)
  }
  if (existing.datasetHash !== datasetHash) {
    throw new Error('Resume manifest mismatch: datasetHash')
  }
  if (existing.scorerVersion !== scorerVersion) {
    throw new Error(`Resume manifest mismatch: scorerVersion (${existing.scorerVersion} !== ${scorerVersion})`)
  }
  if (existing.runs !== runs) {
    throw new Error(`Resume manifest mismatch: runs (${existing.runs} !== ${runs})`)
  }
  if (existing.selection !== (selection ?? null)) {
    throw new Error(`Resume manifest mismatch: selection (${String(existing.selection)} !== ${String(selection ?? null)})`)
  }
  if (existing.commit !== revision.commit) {
    throw new Error('Resume manifest mismatch: revision.commit')
  }
  if (existing.fingerprint !== revision.fingerprint) {
    throw new Error('Resume manifest mismatch: revision.fingerprint')
  }
  if (existing.thresholdVersion !== thresholdVersion) {
    throw new Error(`Resume manifest mismatch: thresholdVersion (${existing.thresholdVersion} !== ${thresholdVersion})`)
  }
  if (!isDeepStrictEqual(existing.suiteHashes, suiteHashes)) {
    throw new Error('Resume manifest mismatch: suiteHashes')
  }
  if (expectedRunId && existing.runId !== expectedRunId) {
    throw new Error(`Resume manifest mismatch: runId (${existing.runId} !== ${expectedRunId})`)
  }

  const byCaseId = new Map<string, number>()
  const byCaseHash = new Map<string, number>()
  for (const job of jobs) {
    byCaseId.set(JSON.stringify([job.sample.suite, job.sample.caseId, job.repeat]), job.index)
    byCaseHash.set(JSON.stringify([job.sample.suite, sha256(job.sample.caseId), job.repeat]), job.index)
  }

  const restoredByIndex = new Map<number, ProductCheckpointEntry>()
  const checkpointPath = join(directory, CHECKPOINT_FILENAME)
  let rawCheckpoint: string | null = null
  try {
    rawCheckpoint = await readFile(checkpointPath, 'utf8')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
  }

  let needsCheckpointRewrite = false
  if (rawCheckpoint !== null && rawCheckpoint.length > 0) {
    const endsWithNewline = rawCheckpoint.endsWith('\n')
    const rawLines = rawCheckpoint.split(/\r?\n/u)
    const nonEmpty: { lineNumber: number; text: string }[] = []
    for (let i = 0; i < rawLines.length; i++) {
      const text = rawLines[i]!
      if (text.trim().length > 0) {
        nonEmpty.push({ lineNumber: i + 1, text })
      }
    }
    if (nonEmpty.length > 0 && !endsWithNewline) {
      needsCheckpointRewrite = true
    }

    for (let i = 0; i < nonEmpty.length; i++) {
      const { lineNumber, text } = nonEmpty[i]!
      const isFinalLine = i === nonEmpty.length - 1
      const entry = parseCheckpointLine(text)
      if (!entry) {
        if (isFinalLine) {
          needsCheckpointRewrite = true
          process.stderr.write(
            `[product-suites] ignored truncated trailing checkpoint line ${lineNumber} in ${CHECKPOINT_FILENAME}\n`,
          )
          break
        }
        throw new Error(`Corrupt checkpoint line ${lineNumber} in ${checkpointPath}`)
      }
      if (entry.record.repeat !== entry.repeat) {
        throw new Error(`Checkpoint repeat mismatch at line ${lineNumber} in ${checkpointPath}`)
      }
      const key = JSON.stringify([entry.suite, entry.caseId, entry.repeat])
      let jobIndex = byCaseId.get(key)
      if (jobIndex === undefined && entry.caseId === entry.record.caseHash) {
        jobIndex = byCaseHash.get(JSON.stringify([entry.suite, entry.record.caseHash, entry.repeat]))
      }
      if (jobIndex === undefined) {
        throw new Error(`Checkpoint entry at line ${lineNumber} does not match any job in this run`)
      }
      const matchedJob = jobs[jobIndex]!
      if (entry.record.caseHash !== sha256(matchedJob.sample.caseId)) {
        throw new Error(`Checkpoint caseHash mismatch at line ${lineNumber} in ${checkpointPath}`)
      }
      if ((split === 'dev' || split === 'local') && entry.outputLine === undefined) {
        throw new Error(`Checkpoint entry missing outputLine at line ${lineNumber} in ${checkpointPath}`)
      }
      assertPrivateSafe(JSON.stringify(entry), sentinels)
      restoredByIndex.set(jobIndex, entry)
    }

    if (needsCheckpointRewrite) {
      const cleanLines = [...restoredByIndex.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, entry]) => JSON.stringify(entry))
      await writeLinesAtomic(checkpointPath, split, cleanLines)
    }
  }

  const updatedManifest: ProductRunManifest = {
    ...existing,
    concurrency,
    resumedAt: new Date().toISOString(),
    scorerVersion,
  }
  await putJSON(join(directory, 'manifest.json'), updatedManifest)

  return { directory, manifest: updatedManifest, restoredByIndex }
}

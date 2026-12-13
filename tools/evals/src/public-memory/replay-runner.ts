import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  memoryStateSchema,
  primaryBootstrapSchema,
  turnV2Schema,
} from '@hachimi/protocol'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import { ensureMacLibraryLinks, prepareIsolatedAgyHomes } from '../mac-library-links.ts'
import {
  cloneConsistentSqliteSnapshot,
  createConsistentSqliteSnapshot,
  importConversationHistory,
  readMemoryConsolidationStatus,
  readSessionMessagesAfterSeq,
  readThreadMaxSeqMap,
} from '../../../../apps/server/src/services/conversation-import.ts'
import type {
  ConversationImportRecord,
  MemoryConsolidationStatus,
} from '../../../../apps/server/src/services/conversation-import.ts'
import {
  AttemptLedgerWriter,
  captureResourcePressureSnapshot,
  normalizeFailureCause,
} from './attempt-ledger.ts'
import {
  extractProbeDiagnostics,
  fetchPrimaryMessagesAfter,
  startIsolatedGatewayInstance,
} from './isolated-gateway.ts'
import type { IsolatedGatewayInstance, ModeBGatewayOptions } from './isolated-gateway.ts'
import {
  buildDeferredConsolidationFailureCause,
  buildTemporalMetadata,
  collectProbeReply,
  computeL1BudgetOccupancy,
  DEFAULT_SEMANTIC_TIME_ZONE,
  drainConsolidationWatermarks,
  evaluateProbeSettlement,
  evaluateUnitValidity,
  formatBenchmarkDate,
  formatProbePrompt,
  localJsonHttpRequest,
  resolveEffectiveProbeDateMs,
  resolveUnitSemanticNowMs,
  summarizeRecallObservations,
} from './replay-helpers.ts'
import type { CollectedProbeReply, ConsolidateApiResponse } from './replay-helpers.ts'
import type {
  AgentReplayInput,
  BenchmarkProbeQuery,
  ConsolidationMode,
  DateShiftMode,
  ProbeExecutionResult,
  ProbeReplySource,
  PublicMemoryRetryPolicy,
  RecallContextObservation,
  StructuredFailureCause,
  UnitReplayResult,
} from './types.ts'
import { DEFAULT_PUBLIC_MEMORY_RETRY_POLICY } from './types.ts'

export {
  buildDeferredConsolidationFailureCause,
  collectProbeReply,
  computeL1BudgetOccupancy,
  drainConsolidationWatermarks,
  ensureMacLibraryLinks,
  evaluateProbeSettlement,
  formatBenchmarkDate,
  formatProbePrompt,
  localJsonHttpRequest,
  prepareIsolatedAgyHomes,
  resolveEffectiveProbeDateMs,
  resolveUnitSemanticNowMs,
  summarizeRecallObservations,
}
export type { CollectedProbeReply, ConsolidateApiResponse, ModeBGatewayOptions }

export type ReplayUnitOptions = {
  consolidationMode: ConsolidationMode
  dateShiftMode?: DateShiftMode
  semanticTimeZone?: string
  gatewayOptions?: ModeBGatewayOptions
  referenceNowMs?: number
  maxConsolidateRounds?: number
  maxConsolidateStallRounds?: number
  retryPolicy?: Partial<PublicMemoryRetryPolicy>
  concurrency?: number
  canonicalUnitId?: string
  attemptLedger?: AttemptLedgerWriter
  sleep?: (ms: number) => Promise<void>
  /** When true, still runs probes even if `fully_consolidated` consolidation failed to complete. Defaults to false. */
  runProbesOnIncompleteConsolidation?: boolean
  /** Optional custom consolidation hook for deterministic offline testing. */
  customConsolidate?: (dbPath: string, sessionId: string) => Promise<ConsolidateApiResponse>
  /** Optional custom probe executor receiving the freshly cloned isolated DB & HOME per probe. */
  customProbeExecutor?: (ctx: {
    probe: BenchmarkProbeQuery
    sentPromptText: string
    effectiveQuestionDateMs: number | null
    effectiveQuestionDateText: string | null
    semanticNowMs: number
    semanticTimeZone: string
    isolatedDbPath: string
    isolatedHomeDir: string
    snapshotPath: string
  }) => Promise<{
    responseText: string
    replySource?: ProbeReplySource
    settledState?: 'idle' | 'blocked_on_user' | 'timeout' | 'error'
    invalidReason?: string | null
    failureCause?: StructuredFailureCause | null
    resolvedModel?: string | null
    resolvedTier?: string | null
    recallContextCalls?: number
    recallEvents?: RecallContextObservation[]
    inputTokens?: number
    cacheReadTokens?: number
    outputTokens?: number
  }>
}

/**
 * Executes a full Mode B benchmark replay for one scenario/persona unit:
 * 1. Authentically imports leak-stripped chronological history into an isolated SQLite DB (`provenance='imported'`),
 *    preserving distinct historical `sessionId`s and defaulting to `original_timestamps` with pinned UTC semantic clock.
 * 2. Drives real `POST /api/memory/consolidate` over `node:http` (no 300s undici timeout, guarded by explicit
 *    finite outer timeout + bounded HTTP_503 backoff retries) while measuring cumulative startup + manual work.
 * 3. Takes a consistent single-file SQLite snapshot via `VACUUM INTO`.
 * 4. Runs EACH probe query from a fresh isolated clone of that snapshot + fresh isolated `HOME`
 *    (with `prepareIsolatedAgyHomes` / `ensureMacLibraryLinks`), authoritative `recallObserver`,
 *    structured failure provenance, `resolvedModel`/`resolvedTier`, and strict probe settlement.
 */
export async function runModeBUnitReplay(
  input: AgentReplayInput,
  options: ReplayUnitOptions,
): Promise<UnitReplayResult> {
  const unitStartMs = Date.now()
  const referenceNowMs = Math.trunc(options.referenceNowMs ?? Date.now())
  const dateShiftMode: DateShiftMode = options.dateShiftMode ?? 'original_timestamps'
  const semanticTimeZone = options.semanticTimeZone ?? DEFAULT_SEMANTIC_TIME_ZONE
  const shiftTimestamps = dateShiftMode !== 'original_timestamps'
  const retryPolicy: PublicMemoryRetryPolicy = {
    ...DEFAULT_PUBLIC_MEMORY_RETRY_POLICY,
    ...(options.gatewayOptions?.consolidateTimeoutMs !== undefined && {
      consolidateStepTimeoutMs: options.gatewayOptions.consolidateTimeoutMs,
    }),
    ...options.retryPolicy,
  }
  const concurrency = options.concurrency ?? 1
  const canonicalUnitId = options.canonicalUnitId ?? input.unitId
  const stageRoot = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-pubmem-unit-')))
  await chmod(stageRoot, 0o700)

  const snapshotPath = join(stageRoot, 'consolidated-snapshot.sqlite')
  let ingestInstance: IsolatedGatewayInstance | undefined

  const recordConsolidateAttempt = options.attemptLedger
    ? async (ev: {
      round: number
      attempt: number
      maxAttempts: number
      phase: 'started' | 'retrying' | 'completed' | 'failed'
      elapsedMs?: number
      status?: string
      failureCause?: StructuredFailureCause | null
    }) => {
      await options.attemptLedger!.append({
        kind: 'consolidate',
        phase: ev.phase,
        timestampIso: new Date().toISOString(),
        canonicalUnitId,
        opaqueUnitId: input.unitId,
        round: ev.round,
        attempt: ev.attempt,
        maxAttempts: ev.maxAttempts,
        concurrency,
        retryPolicy,
        ...(ev.elapsedMs !== undefined && { elapsedMs: ev.elapsedMs }),
        ...(ev.status !== undefined && { status: ev.status }),
        ...(ev.failureCause !== undefined && { failureCause: ev.failureCause }),
        ...(ev.phase === 'retrying' || ev.phase === 'failed' || Boolean(ev.failureCause)
          ? { resourceSnapshot: captureResourcePressureSnapshot() }
          : {}),
      })
    }
    : undefined

  try {
    let ingestDbPath: string
    let sourceVaultKeysPath: string | undefined

    if (options.customConsolidate) {
      const ingestDataDir = join(stageRoot, 'ingest-data')
      await mkdir(ingestDataDir, { recursive: true, mode: 0o700 })
      ingestDbPath = join(ingestDataDir, 'hachimi.sqlite')
    } else {
      if (!options.gatewayOptions) {
        throw new Error('MODE_B_REPLAY_REQUIRES_GATEWAY_OPTIONS_OR_CUSTOM_HOOKS')
      }
      // Prepare DB via import BEFORE starting the gateway so startup recovery sees the complete imported ledger.
      const preDataDir = join(stageRoot, 'pre-ingest')
      await mkdir(preDataDir, { recursive: true, mode: 0o700 })
      const preDbPath = join(preDataDir, 'hachimi.sqlite')
      const importedPre = importConversationHistory(preDbPath, {
        sourceLabel: input.sourceLabel,
        sessions: input.sessions,
        referenceNowMs,
        anchorTimestampMs: input.anchorTimestampMs,
        shiftTimestamps,
      })
      const preStartupStatus = readMemoryConsolidationStatus(preDbPath, importedPre.sessionId)
      const unitSemanticNowMs = resolveUnitSemanticNowMs(input, importedPre, referenceNowMs)
      const preSnap = join(preDataDir, 'pre-snap.sqlite')
      await createConsistentSqliteSnapshot(preDbPath, preSnap)
      ingestInstance = await startIsolatedGatewayInstance({
        label: 'ingest',
        options: options.gatewayOptions,
        sourceSnapshotPath: preSnap,
        semanticNow: () => unitSemanticNowMs,
        semanticTimeZone,
      })
      ingestDbPath = ingestInstance.dbPath
      sourceVaultKeysPath = ingestInstance.vaultKeysPath

      const consolidation = await drainConsolidationWatermarks({
        mode: options.consolidationMode,
        preStartupStatus,
        maxRounds: options.maxConsolidateRounds,
        maxStallRounds: options.maxConsolidateStallRounds,
        retryPolicy,
        onConsolidateAttempt: recordConsolidateAttempt,
        sleep: options.sleep,
        readStatus: () => readMemoryConsolidationStatus(ingestDbPath, importedPre.sessionId),
        consolidateOnce: () => ingestInstance!.consolidateApi<ConsolidateApiResponse>(retryPolicy.consolidateStepTimeoutMs),
        drainFailureDiagnostics: () => ingestInstance!.drainConsolidateDiagnostics(),
      })

      // Refresh L1 occupancy from HTTP endpoint as a secondary check before shutdown.
      try {
        const liveMem = memoryStateSchema.parse(await ingestInstance.api('GET', '/api/memory?format=items&memoryV2=1'))
        consolidation.l1Occupancy = computeL1BudgetOccupancy(liveMem)
      } catch {
        // Keep SQLite-derived L1 occupancy if gateway HTTP endpoint is unavailable after failure.
      }

      const baselineTelemetry = readMemoryConsolidationStatus(ingestDbPath, importedPre.sessionId).telemetry
      await ingestInstance.close(false)
      await createConsistentSqliteSnapshot(ingestDbPath, snapshotPath)

      const shouldRunProbes = options.consolidationMode !== 'fully_consolidated'
        || consolidation.completed
        || Boolean(options.runProbesOnIncompleteConsolidation)

      const probes = shouldRunProbes
        ? await executeIsolatedProbes({
          input,
          canonicalUnitId,
          imported: importedPre,
          unitSemanticNowMs,
          semanticTimeZone,
          snapshotPath,
          sourceVaultKeysPath,
          baselineTelemetry,
          retryPolicy,
          concurrency,
          options,
        })
        : []

      const validity = evaluateUnitValidity(options.consolidationMode, consolidation, probes)
      const resolvedModels = collectResolvedModels(probes)
      const failureCause = consolidation.failureCause ?? probes.find((p) => !p.valid && p.failureCause)?.failureCause ?? null
      await rm(ingestInstance.rootDir, { recursive: true, force: true }).catch(() => undefined)
      return {
        benchmark: input.benchmark,
        unitId: input.unitId,
        ...(options.canonicalUnitId !== undefined && { canonicalUnitId: options.canonicalUnitId }),
        sourceLabel: input.sourceLabel,
        ...validity,
        ...(failureCause && { failureCause }),
        ...(resolvedModels.length > 0 && { resolvedModels }),
        importRecord: {
          importId: importedPre.importId,
          provenance: importedPre.provenance,
          sessionId: importedPre.sessionId,
          importedSessionIds: importedPre.importedSessionIds,
          turnCount: importedPre.turnCount,
          userMessageCount: importedPre.userMessageCount,
          assistantMessageCount: importedPre.assistantMessageCount,
          offsetMs: importedPre.offsetMs,
          offsetWeeks: importedPre.offsetWeeks,
          nonMonotonicAdjustedCount: importedPre.nonMonotonicAdjustedCount ?? 0,
          shiftedMinTimestampMs: importedPre.shiftedMinTimestampMs,
          shiftedMaxTimestampMs: importedPre.shiftedMaxTimestampMs,
          shiftedAnchorTimestampMs: importedPre.shiftedAnchorTimestampMs,
        },
        temporalMetadata: buildTemporalMetadata(dateShiftMode, referenceNowMs, input, importedPre, {
          semanticTimeZone,
          semanticNowMs: unitSemanticNowMs,
        }),
        consolidation,
        snapshotPath,
        probes,
        totalWallClockMs: Date.now() - unitStartMs,
      }
    }

    // Custom hook path (used for fast deterministic integration/unit tests without spawning Gateway)
    const imported = importConversationHistory(ingestDbPath, {
      sourceLabel: input.sourceLabel,
      sessions: input.sessions,
      referenceNowMs,
      anchorTimestampMs: input.anchorTimestampMs,
      shiftTimestamps,
    })
    const preStartupStatus = readMemoryConsolidationStatus(ingestDbPath, imported.sessionId)
    const unitSemanticNowMs = resolveUnitSemanticNowMs(input, imported, referenceNowMs)

    const consolidation = await drainConsolidationWatermarks({
      mode: options.consolidationMode,
      preStartupStatus,
      maxRounds: options.maxConsolidateRounds,
      maxStallRounds: options.maxConsolidateStallRounds,
      retryPolicy,
      onConsolidateAttempt: recordConsolidateAttempt,
      sleep: options.sleep,
      readStatus: () => readMemoryConsolidationStatus(ingestDbPath, imported.sessionId),
      consolidateOnce: () => options.customConsolidate!(ingestDbPath, imported.sessionId),
    })

    const baselineTelemetry = readMemoryConsolidationStatus(ingestDbPath, imported.sessionId).telemetry
    await createConsistentSqliteSnapshot(ingestDbPath, snapshotPath)

    const shouldRunProbes = options.consolidationMode !== 'fully_consolidated'
      || consolidation.completed
      || Boolean(options.runProbesOnIncompleteConsolidation)

    const probes = shouldRunProbes
      ? await executeIsolatedProbes({
        input,
        canonicalUnitId,
        imported,
        unitSemanticNowMs,
        semanticTimeZone,
        snapshotPath,
        sourceVaultKeysPath,
        baselineTelemetry,
        retryPolicy,
        concurrency,
        options,
      })
      : []

    const validity = evaluateUnitValidity(options.consolidationMode, consolidation, probes)
    const resolvedModels = collectResolvedModels(probes)
    const failureCause = consolidation.failureCause ?? probes.find((p) => !p.valid && p.failureCause)?.failureCause ?? null

    return {
      benchmark: input.benchmark,
      unitId: input.unitId,
      ...(options.canonicalUnitId !== undefined && { canonicalUnitId: options.canonicalUnitId }),
      sourceLabel: input.sourceLabel,
      ...validity,
      ...(failureCause && { failureCause }),
      ...(resolvedModels.length > 0 && { resolvedModels }),
      importRecord: {
        importId: imported.importId,
        provenance: imported.provenance,
        sessionId: imported.sessionId,
        importedSessionIds: imported.importedSessionIds,
        turnCount: imported.turnCount,
        userMessageCount: imported.userMessageCount,
        assistantMessageCount: imported.assistantMessageCount,
        offsetMs: imported.offsetMs,
        offsetWeeks: imported.offsetWeeks,
        nonMonotonicAdjustedCount: imported.nonMonotonicAdjustedCount ?? 0,
        shiftedMinTimestampMs: imported.shiftedMinTimestampMs,
        shiftedMaxTimestampMs: imported.shiftedMaxTimestampMs,
        shiftedAnchorTimestampMs: imported.shiftedAnchorTimestampMs,
      },
      temporalMetadata: buildTemporalMetadata(dateShiftMode, referenceNowMs, input, imported, {
        semanticTimeZone,
        semanticNowMs: unitSemanticNowMs,
      }),
      consolidation,
      snapshotPath,
      probes,
      totalWallClockMs: Date.now() - unitStartMs,
    }
  } finally {
    if (ingestInstance) {
      await ingestInstance.close(true).catch(() => undefined)
    }
    await rm(stageRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

function collectResolvedModels(probes: readonly ProbeExecutionResult[]): Array<{ model: string | null; tier: string | null }> {
  const seen = new Set<string>()
  const out: Array<{ model: string | null; tier: string | null }> = []
  for (const p of probes) {
    if (p.resolvedModel === undefined && p.resolvedTier === undefined) continue
    const model = p.resolvedModel ?? null
    const tier = p.resolvedTier ?? null
    if (model === null && tier === null) continue
    const key = `${model ?? ''}@@${tier ?? ''}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push({ model, tier })
    }
  }
  return out
}



async function executeIsolatedProbes(params: {
  input: AgentReplayInput
  canonicalUnitId: string
  imported: ConversationImportRecord
  unitSemanticNowMs: number
  semanticTimeZone: string
  snapshotPath: string
  sourceVaultKeysPath?: string
  baselineTelemetry: MemoryConsolidationStatus['telemetry']
  retryPolicy: PublicMemoryRetryPolicy
  concurrency: number
  options: ReplayUnitOptions
}): Promise<ProbeExecutionResult[]> {
  const results: ProbeExecutionResult[] = []
  const maxProbeAttempts = Math.max(1, 1 + params.retryPolicy.probeMaxRetries)

  for (let i = 0; i < params.input.probes.length; i++) {
    const probe = params.input.probes[i]!
    const effectiveQuestionDateMs = resolveEffectiveProbeDateMs(probe, params.input, params.imported)
    const probeSemanticNowMs = effectiveQuestionDateMs ?? params.unitSemanticNowMs
    const { sentPromptText, effectiveQuestionDateText } = formatProbePrompt(
      probe,
      params.input.benchmark,
      effectiveQuestionDateMs,
    )

    let finalResult: ProbeExecutionResult | undefined

    for (let attempt = 1; attempt <= maxProbeAttempts; attempt++) {
      const probeStartMs = Date.now()
      await params.options.attemptLedger?.append({
        kind: 'probe',
        phase: 'started',
        timestampIso: new Date().toISOString(),
        canonicalUnitId: params.canonicalUnitId,
        opaqueUnitId: params.input.unitId,
        probeId: probe.probeId,
        attempt,
        maxAttempts: maxProbeAttempts,
        concurrency: params.concurrency,
        retryPolicy: params.retryPolicy,
      })

      let attemptResult: ProbeExecutionResult

      if (params.options.customProbeExecutor) {
        const probeDir = await realpath(await mkdtemp(join(tmpdir(), `hachimi-pubmem-probe-${i}-`)))
        await chmod(probeDir, 0o700)
        const isolatedHomeDir = join(probeDir, 'home')
        const isolatedDbPath = join(probeDir, 'data', 'hachimi.sqlite')
        try {
          await mkdir(isolatedHomeDir, { recursive: true, mode: 0o700 })
          await cloneConsistentSqliteSnapshot(params.snapshotPath, isolatedDbPath)
          const out = await params.options.customProbeExecutor({
            probe,
            sentPromptText,
            effectiveQuestionDateMs,
            effectiveQuestionDateText,
            semanticNowMs: probeSemanticNowMs,
            semanticTimeZone: params.semanticTimeZone,
            isolatedDbPath,
            isolatedHomeDir,
            snapshotPath: params.snapshotPath,
          })
          const replySource: ProbeReplySource = out.replySource ?? 'custom'
          const rawSettled = out.settledState ?? 'idle'
          const isReceiptFallback = replySource === 'receipt_fallback'
          const isFailedOrNonIdle = rawSettled !== 'idle'
          const valid = !isFailedOrNonIdle && !isReceiptFallback && !out.invalidReason
          const settledState: ProbeExecutionResult['settledState'] = isReceiptFallback ? 'error' : rawSettled
          const invalidReason = valid
            ? null
            : (isReceiptFallback
              ? 'probe_receipt_fallback_not_final_answer'
              : (out.invalidReason ?? `probe_${rawSettled}`))
          const recallEvents = out.recallEvents ? [...out.recallEvents] : undefined
          const recallSummary = recallEvents ? summarizeRecallObservations(recallEvents) : undefined
          attemptResult = {
            probeId: probe.probeId,
            queryText: probe.queryText,
            sentPromptText,
            effectiveQuestionDateMs,
            effectiveQuestionDateText,
            responseText: out.responseText,
            replySource,
            isolatedSnapshotPath: isolatedDbPath,
            isolatedHomeDir,
            settledState,
            valid,
            invalidReason,
            ...(out.failureCause !== undefined && { failureCause: out.failureCause }),
            ...(out.resolvedModel !== undefined && { resolvedModel: out.resolvedModel }),
            ...(out.resolvedTier !== undefined && { resolvedTier: out.resolvedTier }),
            recallContextCalls: recallSummary ? recallSummary.totalCalls : (out.recallContextCalls ?? 0),
            ...(recallEvents && { recallEvents }),
            ...(recallSummary && { recallSummary }),
            wallClockMs: Date.now() - probeStartMs,
            inputTokens: out.inputTokens ?? 0,
            cacheReadTokens: out.cacheReadTokens ?? 0,
            outputTokens: out.outputTokens ?? 0,
          }
        } catch (error) {
          const failureCause = normalizeFailureCause(error, 'probe')
          attemptResult = {
            probeId: probe.probeId,
            queryText: probe.queryText,
            sentPromptText,
            effectiveQuestionDateMs,
            effectiveQuestionDateText,
            responseText: '',
            replySource: 'empty',
            isolatedSnapshotPath: isolatedDbPath,
            isolatedHomeDir,
            settledState: 'error',
            valid: false,
            invalidReason: 'probe_error:' + (error instanceof Error ? error.message : String(error)),
            failureCause,
            recallContextCalls: 0,
            wallClockMs: Date.now() - probeStartMs,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          }
        } finally {
          await rm(probeDir, { recursive: true, force: true }).catch(() => undefined)
        }
      } else {
        const gatewayOpts = params.options.gatewayOptions
        if (!gatewayOpts) {
          throw new Error('PROBE_EXECUTION_REQUIRES_GATEWAY_OPTIONS')
        }

        const queryInstance = await startIsolatedGatewayInstance({
          label: `probe-${i}-a${attempt}`,
          options: gatewayOpts,
          sourceSnapshotPath: params.snapshotPath,
          sourceVaultKeysPath: params.sourceVaultKeysPath,
          semanticNow: () => probeSemanticNowMs,
          semanticTimeZone: params.semanticTimeZone,
        })

        try {
          const preBoot = primaryBootstrapSchema.parse(
            await queryInstance.api('GET', '/api/primary/bootstrap?limit=50&taskLimit=20&taskThreads=6'),
          )
          const preSyncedSeq = preBoot.syncedSeq
          const preThreadVersions = new Map((preBoot.taskThreads ?? []).map((t) => [t.sessionId, t.version]))
          const preThreadMaxSeqs = readThreadMaxSeqMap(queryInstance.dbPath, preBoot.session.id)

          const posted = await queryInstance.api<{ message?: { id?: string } }>(
            'POST',
            '/api/primary/messages',
            {
              localId: randomUUID(),
              text: sentPromptText,
            },
          )
          const probeUserMessageId = posted?.message?.id

          const waitState = await queryInstance.waitForIdle(gatewayOpts.queryTimeoutMs ?? 180_000)

          const newPrimaryMessages = await fetchPrimaryMessagesAfter(queryInstance.api, preSyncedSeq)
          const postBoot = primaryBootstrapSchema.parse(
            await queryInstance.api('GET', '/api/primary/bootstrap?limit=50&taskLimit=50&taskThreads=6'),
          )
          const postTasksResp = await queryInstance.api<{ tasks?: unknown[] }>('GET', '/api/primary/tasks?limit=50&offset=0')
          const probeTurns: TurnV2[] = (postTasksResp.tasks ?? [])
            .map((t) => turnV2Schema.safeParse(t))
            .filter((parsed): parsed is { success: true; data: TurnV2 } => parsed.success)
            .map((parsed) => parsed.data)
            .filter((t) => probeUserMessageId !== undefined && t.userMessageId === probeUserMessageId)

          const postThreadMaxSeqs = readThreadMaxSeqMap(queryInstance.dbPath, preBoot.session.id)
          const newSubsessionMessages: MessageV2[] = []
          for (const [threadSessionId, postMaxSeq] of Object.entries(postThreadMaxSeqs)) {
            const preMaxSeq = preThreadMaxSeqs[threadSessionId] ?? 0
            if (postMaxSeq > preMaxSeq) {
              newSubsessionMessages.push(...readSessionMessagesAfterSeq(queryInstance.dbPath, threadSessionId, preMaxSeq))
            }
          }

          // Always record exact replySource (`primary_assistant` | `worker_result` | `subsession_assistant` | `receipt_fallback` | `empty`).
          // `evaluateProbeSettlement` STRICTLY forbids `receipt_fallback` and failed/non-terminal turns from passing as valid!
          const collected = collectProbeReply({
            primaryMessages: newPrimaryMessages,
            subsessionMessages: newSubsessionMessages,
            allowReceiptFallback: true,
          })

          const newPendingStartThread = (postBoot.taskThreads ?? []).find(
            (t) => !preThreadVersions.has(t.sessionId) && t.status === 'pending_start',
          )

          const diag = extractProbeDiagnostics(queryInstance.dbPath, probeTurns, queryInstance.failureDiagnostics)
          const settlement = evaluateProbeSettlement({
            waitState,
            probeTurns,
            collected,
            hasNewPendingStartThread: Boolean(newPendingStartThread),
            routerFailureCause: diag.routerFailureCause,
          })

          const postTelemetry = readMemoryConsolidationStatus(queryInstance.dbPath).telemetry
          const recallEvents: RecallContextObservation[] = queryInstance.recallObservations.map((ev) => ({
            caller: ev.caller,
            toolName: ev.toolName,
            mode: ev.mode,
            outcome: ev.outcome,
            resultCount: ev.resultCount,
            latencyMs: ev.latencyMs,
          }))
          const recallSummary = summarizeRecallObservations(recallEvents)

          attemptResult = {
            probeId: probe.probeId,
            queryText: probe.queryText,
            sentPromptText,
            effectiveQuestionDateMs,
            effectiveQuestionDateText,
            responseText: collected.responseText,
            replySource: collected.source,
            isolatedSnapshotPath: queryInstance.dbPath,
            isolatedHomeDir: queryInstance.homeDir,
            settledState: settlement.settledState,
            valid: settlement.valid,
            invalidReason: settlement.invalidReason,
            ...(settlement.failureCause && { failureCause: settlement.failureCause }),
            resolvedModel: diag.resolvedModel,
            resolvedTier: diag.resolvedTier,
            recallContextCalls: recallSummary.totalCalls,
            recallEvents,
            recallSummary,
            wallClockMs: Date.now() - probeStartMs,
            inputTokens: Math.max(0, postTelemetry.totalInputTokens - params.baselineTelemetry.totalInputTokens),
            cacheReadTokens: Math.max(0, postTelemetry.totalCacheReadTokens - params.baselineTelemetry.totalCacheReadTokens),
            outputTokens: Math.max(0, postTelemetry.totalOutputTokens - params.baselineTelemetry.totalOutputTokens),
          }
        } catch (error) {
          const failureCause = normalizeFailureCause(error, 'probe')
          attemptResult = {
            probeId: probe.probeId,
            queryText: probe.queryText,
            sentPromptText,
            effectiveQuestionDateMs,
            effectiveQuestionDateText,
            responseText: '',
            replySource: 'empty',
            isolatedSnapshotPath: queryInstance.dbPath,
            isolatedHomeDir: queryInstance.homeDir,
            settledState: 'error',
            valid: false,
            invalidReason: 'probe_error:' + (error instanceof Error ? error.message : String(error)),
            failureCause,
            recallContextCalls: 0,
            recallEvents: [],
            recallSummary: summarizeRecallObservations([]),
            wallClockMs: Date.now() - probeStartMs,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
          }
        } finally {
          await queryInstance.close(true)
        }
      }

      const willRetry = !attemptResult.valid && attempt < maxProbeAttempts
      await params.options.attemptLedger?.append({
        kind: 'probe',
        phase: attemptResult.valid ? 'completed' : willRetry ? 'retrying' : 'failed',
        timestampIso: new Date().toISOString(),
        canonicalUnitId: params.canonicalUnitId,
        opaqueUnitId: params.input.unitId,
        probeId: probe.probeId,
        attempt,
        maxAttempts: maxProbeAttempts,
        concurrency: params.concurrency,
        retryPolicy: params.retryPolicy,
        elapsedMs: attemptResult.wallClockMs,
        status: attemptResult.settledState,
        valid: attemptResult.valid,
        replySource: attemptResult.replySource,
        resolvedModel: attemptResult.resolvedModel ?? null,
        resolvedTier: attemptResult.resolvedTier ?? null,
        failureCause: attemptResult.failureCause ?? null,
        ...(!attemptResult.valid && { resourceSnapshot: captureResourcePressureSnapshot() }),
      })

      finalResult = attemptResult
      if (attemptResult.valid) break
    }

    results.push(finalResult!)
  }

  return results
}

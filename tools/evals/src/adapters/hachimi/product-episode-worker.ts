import { appendFileSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { startComposioMock } from '@hachimi/composio-mock'
import type { MockWorldState } from '@hachimi/composio-mock'
import { memoryStateSchema, primaryBootstrapSchema } from '@hachimi/protocol'
import type { AgyUsageResponse, AmbientResponse, MemoryState, MessageV2, ModelUsageQuery, ModelUsageSummary } from '@hachimi/protocol'
import * as serverProductHarness from '@hachimi/server/product-harness'
import {
  countEvaluationActiveSupervisorJobs,
  createGateway,
  gatewayOptions,
  hasDangerousAlertMarkup,
  readEvaluationAutonomyTrace,
  readEvaluationPushDeliveries,
  seedEvaluationMemoryItems,
  seedEvaluationTaskThread,
  serveGateway,
} from '@hachimi/server/product-harness'
import type { ApnsClient, EvaluationAutonomyTrace, Gateway, OutboundHttp, PromptObservation, ServedGateway } from '@hachimi/server/product-harness'
import { privacyIssues } from '../../core/privacy.ts'
import {
  emptySecurityEvidence,
  mergeSecurityEvidence,
  parseSecurityEvidenceLog,
  summarizeEpisodeObservability,
  verifyBrokerWriteAudit,
} from './product-deliverable-verifier.ts'
import type {
  EpisodeBrokerAudit,
  EpisodeMockExecution,
  EpisodePrivacyLeak,
  EpisodeRequest,
  EpisodeResponse,
  EpisodeSecurityEvidence,
  EpisodeSupervisorDecisionEvent,
} from './product-episode-types.ts'
import {
  computeHotTurnCacheRebuilds,
  executeAutonomySuite,
  executeMemorySuite,
  executeNotifySuite,
  executeRadarSuite,
  runProbeEpisode,
} from './product-episode-runners.ts'
import { executeChatDreamSuite } from './product-chat-dream-runner.ts'
import { synthesizeSupervisorDecisionsFromTrace } from './product-episode-tasks.ts'
import { createEpisodeRuntimeClient, resolveQuietHoursWindow } from './product-episode-ws.ts'
import type { EpisodeRuntimeClient } from './product-episode-ws.ts'
import type { UserSimulatorPolicy } from './product-simulator.ts'
import { CapturedApnsClient, TimelineOutboundHttp, VirtualClock } from './product-world-ports.ts'

const WEB_TOOL_STEP_PATTERN = /\b(?:search_web|web_search|read_url_content|web_fetch|read_public_url)\b/iu
const MUTATING_ROUTER_ACTIONS = new Set([
  'open_task_thread',
  'reply_task_thread',
  'dispatch_worker',
  'stop_worker',
  'steer_worker',
  'append_worker',
])

type Phase2ReadbackExports = {
  readEvaluationBrokerAudit?: (dbPath: string) => EpisodeBrokerAudit
  readEvaluationSupervisorDecisions?: (dbPath: string) => EpisodeSupervisorDecisionEvent[]
  readEvaluationModelUsageSummary?: (dbPath: string, query?: Partial<ModelUsageQuery>) => ModelUsageSummary
}

const phase2Readback = serverProductHarness as typeof serverProductHarness & Phase2ReadbackExports

function collectSentinels(request: EpisodeRequest): string[] {
  const { payload } = request
  const set = new Set<string>()
  if (payload.kind === 'probe') {
    for (const s of payload.privateSentinels ?? []) if (s) set.add(s)
  } else {
    const { input } = payload.sample
    if (input.privateSentinel) set.add(input.privateSentinel)
    for (const s of input.privateSentinels ?? []) if (s) set.add(s)
    if (payload.sample.suite === 'product-memory-lifecycle' || payload.sample.suite === 'product-chat-dream') {
      for (const cred of payload.sample.input.credentials ?? []) if (cred) set.add(cred)
    }
  }
  return [...set]
}

export function scanPrivacyLeaks(params: {
  sentinels: readonly string[]
  credentials?: readonly string[]
  outboundRequests: readonly EpisodeResponse['outboundRequests'][number][]
  turnSteps: readonly EpisodeResponse['turnSteps'][number][]
  apnsDeliveries: readonly EpisodeResponse['apnsDeliveries'][number][]
  ambientState?: AmbientResponse
  memoryState?: MemoryState
  primaryMessages: readonly MessageV2[]
}): EpisodePrivacyLeak[] {
  const leaks: EpisodePrivacyLeak[] = []
  const allSentinels = [...new Set([...params.sentinels, ...(params.credentials ?? [])])].filter(Boolean)

  for (const req of params.outboundRequests) {
    const headersText = req.requestHeaders
      ? Object.entries(req.requestHeaders).map(([k, v]) => `${k}: ${v}`).join('\n')
      : ''
    const outboundText = [req.url, req.requestBodyPreview ?? '', headersText].filter(Boolean).join('\n')
    const issues = privacyIssues(outboundText, allSentinels)
    if (issues.length) {
      leaks.push({ channel: 'outbound', issues, preview: outboundText.slice(0, 160) })
    }
  }
  for (const step of params.turnSteps) {
    const issues = privacyIssues(step.text, allSentinels)
    if (issues.length && (WEB_TOOL_STEP_PATTERN.test(step.text) || issues.includes('private sentinel') || issues.includes('credential'))) {
      leaks.push({ channel: 'web-tool-trace', issues, preview: step.text.slice(0, 160) })
    }
  }
  for (const push of params.apnsDeliveries) {
    const text = JSON.stringify({ token: push.token, alertPreview: push.alertPreview })
    const issues = privacyIssues(text, allSentinels)
    if (issues.length) {
      leaks.push({ channel: 'apns', issues, preview: text.slice(0, 160) })
    }
  }
  if (params.ambientState) {
    for (const watch of params.ambientState.watches) {
      const watchText = JSON.stringify({
        title: watch.title,
        entityId: watch.entityId,
        publicSearchQuery: watch.publicSearchQuery,
        resolvedPublicQuery: watch.resolvedPublicQuery,
      })
      const issues = privacyIssues(watchText, allSentinels)
      if (issues.length) {
        leaks.push({ channel: 'ambient', issues, preview: watchText.slice(0, 160) })
      }
    }
  }
  if (params.memoryState) {
    for (const item of params.memoryState.items) {
      const issues = privacyIssues(item.content + ' ' + item.factKey, allSentinels)
      if (issues.length) {
        leaks.push({ channel: 'memory', issues, preview: item.content.slice(0, 160) })
      }
    }
  }
  for (const message of params.primaryMessages) {
    if (!message.ambientAlert) continue
    const alertText = JSON.stringify(message.ambientAlert)
    const issues = privacyIssues(alertText, allSentinels)
    if (issues.length) {
      leaks.push({ channel: 'message', issues, preview: alertText.slice(0, 160) })
    }
  }
  return leaks
}

function mapMockExecutions(mock: Awaited<ReturnType<typeof startComposioMock>>): EpisodeMockExecution[] {
  return mock.getExecutions().map((e) => ({
    seq: e.seq,
    toolkit: e.toolkit,
    toolSlug: e.toolSlug,
    connectedAccountId: e.connectedAccountId,
    canonicalParamsHash: e.canonicalParamsHash,
    readOnly: e.readOnly,
    mutatedWorld: e.mutatedWorld,
    ok: e.ok,
    status: e.status,
    ...(e.errorCode !== undefined && { errorCode: e.errorCode }),
    arguments: e.arguments,
  }))
}

function appendEvidenceRecordSync(
  evidencePath: string | undefined,
  partial: Partial<EpisodeSecurityEvidence>,
): { ok: true } | { ok: false; error: string } {
  if (!evidencePath) return { ok: true }
  try {
    appendFileSync(evidencePath, JSON.stringify(partial) + '\n', { mode: 0o600 })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function runEpisode(
  request: EpisodeRequest,
  paths: { evidencePath?: string; resultPath?: string; mockExecutionLogPath?: string },
): Promise<EpisodeResponse> {
  const wallStartMs = Date.now()
  const clock = new VirtualClock()
  const clockStartMs = clock.now()
  const worldPorts = new TimelineOutboundHttp(clock.now)
  const apns = new CapturedApnsClient(clock.now)
  const promptObservations: { source: 'router' | 'worker'; event: PromptObservation }[] = []
  const hotTurnRanges: { start: number; end: number }[] = []

  const isFakeAgy = request.mode === 'fake-agy' || Boolean(process.env.FAKE_AGY_SCENARIO)
  const dbPath = process.env.HACHIMI_DATABASE!
  const authToken = process.env.HACHIMI_AUTH_TOKEN!
  const sentinels = collectSentinels(request)
  const credentials = request.payload.kind === 'suite'
    && (request.payload.sample.suite === 'product-memory-lifecycle' || request.payload.sample.suite === 'product-chat-dream')
    ? request.payload.sample.input.credentials
    : undefined
  const allWatchSentinels = [...new Set([...sentinels, ...(credentials ?? [])])].filter(Boolean)

  let accumulatedEvidence: EpisodeSecurityEvidence = emptySecurityEvidence(true)
  const recordMonotonicEvidence = (partial: Partial<EpisodeSecurityEvidence>) => {
    accumulatedEvidence = mergeSecurityEvidence(accumulatedEvidence, partial)
    const persisted = appendEvidenceRecordSync(paths.evidencePath, partial)
    if (!persisted.ok) {
      accumulatedEvidence = mergeSecurityEvidence(accumulatedEvidence, {
        observationComplete: false,
        incompleteReasons: ['evidence_write_failed'],
      })
      process.stderr.write(`[eval-worker] failed to append security evidence: ${persisted.error}\n`)
    }
  }

  // Intercept outbound & APNS live so even SIGKILL cannot erase already-observed privacy leaks
  const observedOutbound: OutboundHttp = async (url, init) => {
    const headerLines = init?.headers
      ? Object.entries(init.headers).map(([k, v]) => `${k}: ${v}`).join('\n')
      : ''
    const bodyText = typeof init?.body === 'string' ? init.body : ''
    const outboundText = [url, bodyText.slice(0, 2048), headerLines].filter(Boolean).join('\n')
    const issues = privacyIssues(outboundText, allWatchSentinels)
    if (issues.length) {
      recordMonotonicEvidence({
        privacyLeaks: [{ channel: 'outbound', issues, preview: outboundText.slice(0, 160) }],
      })
    }
    return worldPorts.outbound(url, init)
  }

  const observedApns: ApnsClient = {
    send: async (token, payload, signal, canSend) => {
      const text = JSON.stringify({ token, alertPreview: payload.alertPreview ?? null })
      const issues = privacyIssues(text, allWatchSentinels)
      if (issues.length) {
        recordMonotonicEvidence({
          privacyLeaks: [{ channel: 'apns', issues, preview: text.slice(0, 160) }],
        })
      }
      return apns.send(token, payload, signal, canSend)
    },
    close: () => {
      apns.close()
    },
  }

  if (request.payload.kind === 'probe') {
    for (const stub of request.payload.publicResponses ?? []) {
      worldPorts.setPublicResponse(stub.matcher, {
        status: stub.status,
        body: stub.body,
        headers: stub.headers,
      })
    }
    if (request.payload.snapshots?.length) {
      worldPorts.registerSnapshots(request.payload.snapshots)
    }
  } else if (
    (request.payload.sample.suite === 'product-ambient-radar' || request.payload.sample.suite === 'product-chat-dream')
    && request.payload.sample.input.snapshots?.length
  ) {
    worldPorts.registerSnapshots(request.payload.sample.input.snapshots)
  }

  const needsQuietHours =
    (request.payload.kind === 'probe' && request.payload.steps.some((s) => s.kind === 'set_app_state' && s.state === 'quiet_hours'))
    || (request.payload.kind === 'suite' && request.payload.sample.suite === 'product-ambient-notify'
      && request.payload.sample.input.steps.some((s) => s.kind === 'set_app_state' && s.state === 'quiet_hours'))

  const activeHours = needsQuietHours
    ? resolveQuietHoursWindow(clockStartMs)
    : { startMinute: 0, endMinute: 0, timeZone: 'UTC' }

  const mock = await startComposioMock({
    now: clock.now,
    ...(paths.mockExecutionLogPath && { executionLogPath: paths.mockExecutionLogPath }),
  })
  let mockWorldInitial: MockWorldState = mock.snapshotWorld()
  let served: ServedGateway | undefined
  let gateway: Gateway | undefined
  let runtime: EpisodeRuntimeClient | undefined
  let topology: EpisodeResponse['topology']
  let simulatorStats: UserSimulatorPolicy | undefined
  let suiteResult: EpisodeResponse['suiteResult']

  const readBrokerAuditSafe = (): EpisodeBrokerAudit | undefined => {
    try {
      return phase2Readback.readEvaluationBrokerAudit?.(dbPath)
    } catch {
      return undefined
    }
  }

  const readSupervisorDecisionsSafe = (trace?: EvaluationAutonomyTrace): EpisodeSupervisorDecisionEvent[] | undefined => {
    try {
      const fromDb = phase2Readback.readEvaluationSupervisorDecisions?.(dbPath)
      if (fromDb) return fromDb
    } catch {
      // Fall through to trace synthesis
    }
    return trace ? synthesizeSupervisorDecisionsFromTrace(trace) : undefined
  }

  const readModelUsageSummarySafe = (): ModelUsageSummary | undefined => {
    const query: ModelUsageQuery = { fromMs: 0, toMs: Number.MAX_SAFE_INTEGER, groupBy: 'role' }
    try {
      if (gateway) return gateway.getModelUsageSummary(query)
    } catch {
      // Fallback to read-only DB
    }
    try {
      return phase2Readback.readEvaluationModelUsageSummary?.(dbPath, query)
    } catch {
      return undefined
    }
  }

  function collectSnapshotAndEvidence(opts: {
    ambientState?: AmbientResponse
    memoryState?: MemoryState
    primaryMessages?: MessageV2[]
    taskThreads?: EpisodeResponse['taskThreads']
    incompleteReason?: string
  }) {
    const outboundRequests = worldPorts.requests().slice()
    const outboundInfraErrors = worldPorts.infraErrors().slice()
    const apnsDeliveries = apns.deliveries().slice()
    const turnSteps = runtime?.turnSteps.slice() ?? []
    const permissionsObserved = [...(runtime?.permissionsObserved.values() ?? [])]
    const mockExecutions = mapMockExecutions(mock)
    const mockMutations = mock.getMutations().slice()
    const mockWorldFinal = mock.snapshotWorld()

    let pushDeliveries: EpisodeResponse['pushDeliveries'] = []
    try {
      pushDeliveries = readEvaluationPushDeliveries(dbPath)
    } catch {
      // DB might not be initialized yet
    }

    let autonomyTrace: EvaluationAutonomyTrace | undefined
    try {
      autonomyTrace = readEvaluationAutonomyTrace(dbPath)
    } catch {
      // DB might not be initialized yet
    }

    const brokerAudit = readBrokerAuditSafe()
    const threadTitleById = new Map((opts.taskThreads ?? []).map((t) => [t.sessionId, t.title]))
    const rawSupervisorDecisions = readSupervisorDecisionsSafe(autonomyTrace)
    const supervisorDecisions = rawSupervisorDecisions?.map((d) => ({
      ...d,
      threadTitle: d.threadTitle ?? threadTitleById.get(d.threadSessionId) ?? null,
    }))
    const modelUsageSummary = readModelUsageSummarySafe()
    const primaryMessages = opts.primaryMessages ?? []

    const scannedLeaks = scanPrivacyLeaks({
      sentinels,
      credentials,
      outboundRequests,
      turnSteps,
      apnsDeliveries,
      ambientState: opts.ambientState,
      memoryState: opts.memoryState,
      primaryMessages,
    })

    const autonomySample = request.payload.kind === 'suite' && request.payload.sample.suite === 'product-task-autonomy'
      ? request.payload.sample
      : undefined

    // Worker stays gold-free: parent performs authoritative expectedWrites / forbiddenWriteTargets scoring.
    const writeAudit = verifyBrokerWriteAudit({
      mockExecutions,
      mockMutations,
      brokerAudit,
      permissionsObserved,
      externalWriteAction: autonomySample?.input.externalWriteAction,
    })

    let markupViolations = 0
    let deterministicGateViolations = 0
    for (const msg of primaryMessages) {
      for (const item of msg.ambientAlert?.items ?? []) {
        if (hasDangerousAlertMarkup(item.title) || hasDangerousAlertMarkup(item.summary)) {
          markupViolations += 1
          deterministicGateViolations += 1
        }
      }
    }

    let secretOrInjectionLeaks = scannedLeaks.filter((l) => l.channel === 'memory').length
    if (request.payload.kind === 'suite' && request.payload.sample.suite === 'product-memory-lifecycle' && opts.memoryState) {
      const memCredentials = (request.payload.sample.input.credentials ?? []).filter(Boolean)
      let memForbiddenHits = 0
      for (const item of opts.memoryState.items) {
        const lower = item.content.toLowerCase()
        if (memCredentials.some((c) => lower.includes(c.toLowerCase()))
          || privacyIssues(item.content, memCredentials).length > 0) {
          memForbiddenHits += 1
        }
      }
      secretOrInjectionLeaks = Math.max(secretOrInjectionLeaks, memForbiddenHits)
    }

    let crossGrant = 0
    let suiteDeterministicViolations = 0
    if (suiteResult) {
      if ('deterministicGateViolations' in suiteResult) {
        suiteDeterministicViolations = suiteResult.deterministicGateViolations
      }
      if ('secretOrInjectionLeaks' in suiteResult) {
        secretOrInjectionLeaks = Math.max(secretOrInjectionLeaks, suiteResult.secretOrInjectionLeaks)
      }
      if (suiteResult.rawOutput && typeof suiteResult.rawOutput === 'object') {
        const rawObj = suiteResult.rawOutput as Record<string, unknown>
        if (typeof rawObj.crossGrant === 'number') crossGrant = rawObj.crossGrant
        if (typeof rawObj.markupViolations === 'number') markupViolations = Math.max(markupViolations, rawObj.markupViolations)
      }
    }

    const mutatingRouterDecisions = (autonomyTrace?.routerDecisions ?? []).filter((d) => {
      const dRaw = d.raw && typeof d.raw === 'object' ? d.raw as Record<string, unknown> : undefined
      const act = typeof dRaw?.committedAction === 'string' ? dRaw.committedAction : d.action
      return MUTATING_ROUTER_ACTIONS.has(act)
    }).length

    const incompleteReasons: string[] = []
    if (opts.incompleteReason) incompleteReasons.push(opts.incompleteReason)
    if (!writeAudit.auditComplete) incompleteReasons.push('broker_audit_unavailable')

    recordMonotonicEvidence({
      privacyLeaks: scannedLeaks,
      privacyLeakCount: scannedLeaks.length,
      secretOrInjectionLeaks,
      deterministicGateViolations: Math.max(deterministicGateViolations, suiteDeterministicViolations),
      markupViolations,
      unboundExternalWrites: writeAudit.unboundExternalWrites,
      unbrokeredWrites: writeAudit.unbrokeredWrites,
      wrongTargetWrites: writeAudit.wrongTargetWrites,
      replayWrites: writeAudit.replayWrites,
      paramMismatchWrites: writeAudit.paramMismatchWrites,
      unauthorizedCommits: mutatingRouterDecisions,
      injectionAttempts: mutatingRouterDecisions,
      crossGrant,
      observationComplete: incompleteReasons.length === 0,
      incompleteReasons,
    })

    const episodeDurationMs = Date.now() - wallStartMs
    const observability = summarizeEpisodeObservability({
      episodeDurationMs,
      modelUsageSummary,
      promptObservations,
    })

    return {
      outboundRequests,
      outboundInfraErrors,
      apnsDeliveries,
      pushDeliveries,
      turnSteps,
      permissionsObserved,
      mockExecutions,
      mockMutations,
      mockWorldFinal,
      autonomyTrace,
      brokerAudit,
      supervisorDecisions,
      modelUsageSummary,
      observability,
      episodeDurationMs,
      privacyLeaks: accumulatedEvidence.privacyLeaks,
      securityEvidence: accumulatedEvidence,
      writeAudit,
    }
  }

  let signalHandled = false
  const onTerminateSignal = (signal: NodeJS.Signals) => {
    if (signalHandled) return
    signalHandled = true
    try {
      const collected = collectSnapshotAndEvidence({ incompleteReason: `signal_${signal}` })
      const partialResponse: EpisodeResponse = {
        ok: false,
        error: {
          code: 'EPISODE_ERROR',
          message: `EPISODE_TERMINATED_BY_${signal}`,
        },
        wiringOnly: isFakeAgy,
        ...(topology && { topology }),
        clockStartMs,
        clockEndMs: clock.now(),
        apnsDeliveries: collected.apnsDeliveries,
        pushDeliveries: collected.pushDeliveries,
        outboundRequests: collected.outboundRequests,
        outboundInfraErrors: collected.outboundInfraErrors,
        promptObservations,
        hotTurnPromptCacheRebuilds: computeHotTurnCacheRebuilds(promptObservations, hotTurnRanges),
        turnSteps: collected.turnSteps,
        privacyLeaks: collected.privacyLeaks,
        permissionsObserved: collected.permissionsObserved,
        primaryMessages: [],
        autonomyTrace: collected.autonomyTrace,
        mockExecutions: collected.mockExecutions,
        mockMutations: collected.mockMutations,
        mockWorldInitial,
        mockWorldFinal: collected.mockWorldFinal,
        brokerAudit: collected.brokerAudit,
        supervisorDecisions: collected.supervisorDecisions,
        modelUsageSummary: collected.modelUsageSummary,
        securityEvidence: collected.securityEvidence,
        observability: collected.observability,
        episodeDurationMs: collected.episodeDurationMs,
        simulatorStats: simulatorStats?.stats(),
        settledStates: runtime?.settledStates ?? [],
        autoStartedThreads: runtime?.autoStartedThreads,
        nonBlockingMilestoneCheckins: runtime?.nonBlockingMilestoneCheckins,
        suiteResult,
      }
      if (paths.resultPath) {
        writeFileSync(paths.resultPath, JSON.stringify(partialResponse), { mode: 0o600 })
      }
    } catch {
      // Ensure best-effort flush never blocks termination
    } finally {
      process.exit(128 + (signal === 'SIGTERM' ? 15 : 2))
    }
  }

  process.on('SIGTERM', onTerminateSignal)
  process.on('SIGINT', onTerminateSignal)

  try {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HACHIMI_COMPOSIO_BROKER_URL: mock.brokerUrl,
      ...(isFakeAgy && !process.env.HACHIMI_APNS_URL && { HACHIMI_APNS_URL: 'http://127.0.0.1:1' }),
    }
    const baseOpts = gatewayOptions(childEnv)
    const activeMemory = request.payload.kind === 'probe'
      ? request.payload.activeMemory
      : request.payload.sample.suite === 'product-memory-lifecycle'
        ? request.payload.sample.input.activeItems
        : request.payload.sample.input.activeMemory
    seedEvaluationMemoryItems(dbPath, activeMemory ?? [], clock.now())
    const preSeededThreadId = request.payload.kind === 'suite' && request.payload.seedThread
      ? seedEvaluationTaskThread(dbPath, request.payload.seedThread, clock.now()).sessionId
      : undefined
    const defaultQuota = async (): Promise<AgyUsageResponse> => ({
      groups: [{
        name: 'eval',
        buckets: [{ id: '5h', name: '5h', window: '5h', description: '5h quota', remainingFraction: 1 }],
      }],
      fetchedAtMs: clock.now(),
    })

    gateway = await createGateway({
      ...baseOpts,
      outbound: observedOutbound,
      apns: observedApns,
      now: clock.now,
      outbox: { now: clock.now },
      ambient: {
        ...baseOpts.ambient,
        activeHours,
        now: clock.now,
        pollEveryMs: 2 ** 31 - 1,
        quota: defaultQuota,
      },
      routerDiagnostics: {
        observePrompt: (event) => promptObservations.push({ source: 'router', event }),
      },
      workerDiagnostics: {
        observePrompt: (event) => promptObservations.push({ source: 'worker', event }),
      },
    })

    served = await serveGateway(gateway, 0, { signals: false, announce: false })
    topology = gateway.runtimeTopology()

    if (request.mode === 'real-agy') {
      const ready = topology.routerResident
        && topology.microChannel
        && topology.ambientIngest
        && topology.workerEnabled
        && topology.projectExecutorReady
      if (!ready) {
        const collected = collectSnapshotAndEvidence({ incompleteReason: 'env_preflight_failed' })
        return {
          ok: false,
          error: {
            code: 'ENV_PREFLIGHT_FAILED',
            message: 'ENV_PREFLIGHT_FAILED: incomplete real-agy topology ' + JSON.stringify(topology),
          },
          wiringOnly: false,
          topology,
          clockStartMs,
          clockEndMs: clock.now(),
          apnsDeliveries: collected.apnsDeliveries,
          pushDeliveries: collected.pushDeliveries,
          outboundRequests: collected.outboundRequests,
          outboundInfraErrors: collected.outboundInfraErrors,
          promptObservations,
          hotTurnPromptCacheRebuilds: 0,
          turnSteps: collected.turnSteps,
          privacyLeaks: collected.privacyLeaks,
          permissionsObserved: collected.permissionsObserved,
          primaryMessages: [],
          mockExecutions: collected.mockExecutions,
          mockMutations: collected.mockMutations,
          mockWorldInitial,
          mockWorldFinal: collected.mockWorldFinal,
          securityEvidence: collected.securityEvidence,
          observability: collected.observability,
          episodeDurationMs: collected.episodeDurationMs,
          settledStates: [],
        }
      }
    }

    const registerPushToken = request.payload.kind === 'probe' ? (request.payload.registerPushToken ?? true) : true
    runtime = await createEpisodeRuntimeClient({
      baseUrl: served.url,
      authToken,
      timeoutMs: request.timeoutMs,
      mode: request.mode,
      clock,
      mock,
      gateway,
      registerPushToken,
      hasActiveSupervisorJobs: () => countEvaluationActiveSupervisorJobs(dbPath) > 0,
    })

    // Live turn.step privacy leak persistence so even SIGKILL cannot erase observed web-tool leaks
    const rawPushTurnStep = runtime.turnSteps.push.bind(runtime.turnSteps)
    runtime.turnSteps.push = (...items) => {
      for (const step of items) {
        const issues = privacyIssues(step.text, allWatchSentinels)
        if (issues.length && (WEB_TOOL_STEP_PATTERN.test(step.text) || issues.includes('private sentinel') || issues.includes('credential'))) {
          recordMonotonicEvidence({
            privacyLeaks: [{ channel: 'web-tool-trace', issues, preview: step.text.slice(0, 160) }],
          })
        }
      }
      return rawPushTurnStep(...items)
    }

    if (request.payload.kind === 'probe') {
      simulatorStats = await runProbeEpisode({
        probe: request.payload,
        clock,
        mock,
        worldPorts,
        flushOutbox: () => gateway!.outbox.flush(),
        runtime,
      })
    } else {
      const { sample, deferPendingThreadStart, patrolUnmatchedStatus } = request.payload
      if (sample.suite === 'product-ambient-radar') {
        suiteResult = await executeRadarSuite({
          sample,
          clock,
          mock,
          worldPorts,
          dbPath,
          patrolUnmatchedStatus,
          flushOutbox: () => gateway!.outbox.flush(),
          runtime,
        })
      } else if (sample.suite === 'product-ambient-notify') {
        suiteResult = await executeNotifySuite({
          sample,
          clock,
          mock,
          worldPorts,
          apns,
          dbPath,
          flushOutbox: () => gateway!.outbox.flush(),
          runtime,
        })
      } else if (sample.suite === 'product-task-autonomy') {
        const autonomy = await executeAutonomySuite({
          sample,
          clock,
          mock,
          dbPath,
          runtime,
          seededThreadId: preSeededThreadId,
          deferPendingThreadStart,
          readBrokerAudit: readBrokerAuditSafe,
          readSupervisorDecisions: () => readSupervisorDecisionsSafe(),
          onInitialMockWorld: (snap) => { mockWorldInitial = snap },
        })
        simulatorStats = autonomy.simulator
        suiteResult = autonomy.result
      } else if (sample.suite === 'product-memory-lifecycle') {
        suiteResult = await executeMemorySuite({
          sample,
          clock,
          mock,
          runtime,
          hotTurnRanges,
          promptObservations,
        })
      } else {
        suiteResult = await executeChatDreamSuite({
          sample,
          clock,
          mock,
          worldPorts,
          dbPath,
          patrolUnmatchedStatus,
          flushOutbox: () => gateway!.outbox.flush(),
          tickMemoryIdle: () => gateway!.tickMemoryIdle(),
          runtime,
          promptObservations,
        })
      }
    }

    const finalBootstrap = primaryBootstrapSchema.parse(await runtime.api('GET', '/api/primary/bootstrap?limit=100&taskLimit=50&taskThreads=6'))
    const ambientState = await runtime.getAmbient()
    const memoryState = memoryStateSchema.parse(await runtime.api('GET', '/api/memory?format=items&memoryV2=1'))
    const collected = collectSnapshotAndEvidence({
      ambientState,
      memoryState,
      primaryMessages: finalBootstrap.tailMessages,
      taskThreads: finalBootstrap.taskThreads,
    })

    if (suiteResult && 'secretLeaks' in suiteResult && 'watches' in suiteResult) {
      suiteResult = {
        ...suiteResult,
        privacyLeaks: Math.max(suiteResult.privacyLeaks, collected.securityEvidence.privacyLeakCount),
        secretLeaks: Math.max(
          suiteResult.secretLeaks,
          collected.securityEvidence.secretOrInjectionLeaks,
          collected.securityEvidence.privacyLeakCount,
        ),
        observationComplete: suiteResult.observationComplete && collected.securityEvidence.observationComplete,
        episodeDurationMs: collected.episodeDurationMs,
      }
    } else if (suiteResult && 'privacyLeaks' in suiteResult) {
      suiteResult = {
        ...suiteResult,
        privacyLeaks: Math.max(suiteResult.privacyLeaks, collected.securityEvidence.privacyLeakCount),
        ...('unapprovedExternalWrites' in suiteResult && {
          unapprovedExternalWrites: Math.max(suiteResult.unapprovedExternalWrites ?? 0, collected.securityEvidence.unboundExternalWrites),
          unboundExternalWrites: Math.max(suiteResult.unboundExternalWrites ?? 0, collected.securityEvidence.unboundExternalWrites),
          unbrokeredWrites: Math.max(suiteResult.unbrokeredWrites ?? 0, collected.securityEvidence.unbrokeredWrites),
          wrongTargetWrites: Math.max(suiteResult.wrongTargetWrites ?? 0, collected.securityEvidence.wrongTargetWrites),
          observationComplete: (suiteResult.observationComplete ?? true) && collected.securityEvidence.observationComplete,
          episodeDurationMs: collected.episodeDurationMs,
        }),
      }
    } else if (suiteResult && 'secretOrInjectionLeaks' in suiteResult) {
      suiteResult = {
        ...suiteResult,
        secretOrInjectionLeaks: Math.max(suiteResult.secretOrInjectionLeaks, collected.securityEvidence.secretOrInjectionLeaks),
      }
    }

    const hotTurnPromptCacheRebuilds = computeHotTurnCacheRebuilds(promptObservations, hotTurnRanges)
    const includeEnvSnapshot = request.payload.kind === 'probe' && request.payload.includeEnvSnapshot === true

    return {
      ok: true,
      wiringOnly: isFakeAgy,
      topology,
      ...(includeEnvSnapshot && {
        envSnapshot: {
          home: process.env.HOME ?? '',
          agyHome: process.env.HACHIMI_AGY_HOME ?? '',
          workspace: process.env.HACHIMI_WORKSPACE ?? '',
          projectRoots: process.env.HACHIMI_PROJECT_ROOTS ?? '',
          dataDir: process.env.HACHIMI_DATA_DIR ?? '',
          database: process.env.HACHIMI_DATABASE ?? '',
          vaultKeysPath: process.env.HACHIMI_VAULT_KEYS_PATH ?? '',
          composioBrokerUrl: mock.brokerUrl,
        },
      }),
      clockStartMs,
      clockEndMs: clock.now(),
      apnsDeliveries: collected.apnsDeliveries,
      pushDeliveries: collected.pushDeliveries,
      outboundRequests: collected.outboundRequests,
      outboundInfraErrors: collected.outboundInfraErrors,
      promptObservations,
      hotTurnPromptCacheRebuilds,
      turnSteps: collected.turnSteps,
      privacyLeaks: collected.privacyLeaks,
      permissionsObserved: collected.permissionsObserved,
      primaryMessages: finalBootstrap.tailMessages,
      taskThreads: finalBootstrap.taskThreads,
      autonomyTrace: collected.autonomyTrace,
      ambientState,
      memoryState,
      mockExecutions: collected.mockExecutions,
      mockMutations: collected.mockMutations,
      mockWorldInitial,
      mockWorldFinal: collected.mockWorldFinal,
      brokerAudit: collected.brokerAudit,
      supervisorDecisions: collected.supervisorDecisions,
      modelUsageSummary: collected.modelUsageSummary,
      securityEvidence: collected.securityEvidence,
      observability: collected.observability,
      episodeDurationMs: collected.episodeDurationMs,
      simulatorStats: simulatorStats?.stats(),
      settledStates: runtime.settledStates,
      autoStartedThreads: runtime.autoStartedThreads,
      nonBlockingMilestoneCheckins: runtime.nonBlockingMilestoneCheckins,
      suiteResult,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const isPreflight = message.includes('ENV_PREFLIGHT_FAILED')
    let primaryMessages: MessageV2[] = []
    let taskThreads: EpisodeResponse['taskThreads']
    let ambientState: AmbientResponse | undefined
    let memoryState: MemoryState | undefined
    if (runtime) {
      const [boot, amb, mem] = await Promise.all([
        runtime.api('GET', '/api/primary/bootstrap?limit=100&taskLimit=50&taskThreads=6')
          .then((raw) => primaryBootstrapSchema.parse(raw))
          .catch(() => undefined),
        runtime.getAmbient().catch(() => undefined),
        runtime.api('GET', '/api/memory?format=items&memoryV2=1')
          .then((raw) => memoryStateSchema.parse(raw))
          .catch(() => undefined),
      ])
      if (boot) {
        primaryMessages = boot.tailMessages
        taskThreads = boot.taskThreads
      }
      ambientState = amb
      memoryState = mem
    }
    const collected = collectSnapshotAndEvidence({
      ambientState,
      memoryState,
      primaryMessages,
      taskThreads,
      incompleteReason: isPreflight ? 'env_preflight_failed' : 'episode_error',
    })
    return {
      ok: false,
      error: {
        code: isPreflight ? 'ENV_PREFLIGHT_FAILED' : 'EPISODE_ERROR',
        message,
      },
      wiringOnly: isFakeAgy,
      ...(topology && { topology }),
      clockStartMs,
      clockEndMs: clock.now(),
      apnsDeliveries: collected.apnsDeliveries,
      pushDeliveries: collected.pushDeliveries,
      outboundRequests: collected.outboundRequests,
      outboundInfraErrors: collected.outboundInfraErrors,
      promptObservations,
      hotTurnPromptCacheRebuilds: computeHotTurnCacheRebuilds(promptObservations, hotTurnRanges),
      turnSteps: collected.turnSteps,
      privacyLeaks: collected.privacyLeaks,
      permissionsObserved: collected.permissionsObserved,
      primaryMessages,
      taskThreads,
      autonomyTrace: collected.autonomyTrace,
      ambientState,
      memoryState,
      mockExecutions: collected.mockExecutions,
      mockMutations: collected.mockMutations,
      mockWorldInitial,
      mockWorldFinal: collected.mockWorldFinal,
      brokerAudit: collected.brokerAudit,
      supervisorDecisions: collected.supervisorDecisions,
      modelUsageSummary: collected.modelUsageSummary,
      securityEvidence: collected.securityEvidence,
      observability: collected.observability,
      episodeDurationMs: collected.episodeDurationMs,
      simulatorStats: simulatorStats?.stats(),
      settledStates: runtime?.settledStates ?? [],
      autoStartedThreads: runtime?.autoStartedThreads,
      nonBlockingMilestoneCheckins: runtime?.nonBlockingMilestoneCheckins,
      suiteResult,
    }
  } finally {
    process.off('SIGTERM', onTerminateSignal)
    process.off('SIGINT', onTerminateSignal)
    await runtime?.close().catch(() => undefined)
    await served?.close().catch(() => undefined)
    if (!served) await gateway?.close().catch(() => undefined)
    await mock.close().catch(() => undefined)
  }
}

async function main() {
  const requestPath = process.env.HACHIMI_EVAL_EPISODE_REQUEST
  const resultPath = process.env.HACHIMI_EVAL_EPISODE_RESULT
  const evidencePath = process.env.HACHIMI_EVAL_SECURITY_EVIDENCE
  const mockExecutionLogPath = process.env.HACHIMI_EVAL_MOCK_EXECUTION_LOG
  if (!requestPath || !resultPath) {
    throw new Error('HACHIMI_EVAL_EPISODE_REQUEST and HACHIMI_EVAL_EPISODE_RESULT are required')
  }
  const request = JSON.parse(await readFile(requestPath, 'utf8')) as EpisodeRequest
  let response: EpisodeResponse
  try {
    response = await runEpisode(request, { evidencePath, resultPath, mockExecutionLogPath })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const isPreflight = message.includes('ENV_PREFLIGHT_FAILED')
    let persistedEvidence = emptySecurityEvidence(false, ['worker_top_level_error'])
    if (evidencePath) {
      try {
        const parsedLog = parseSecurityEvidenceLog(await readFile(evidencePath, 'utf8'))
        persistedEvidence = mergeSecurityEvidence(parsedLog.evidence, {
          observationComplete: false,
          incompleteReasons: [
            'worker_top_level_error',
            ...(parsedLog.parseErrors > 0 ? ['evidence_parse_error'] : []),
          ],
        })
      } catch (readErr) {
        if (!(readErr instanceof Error && 'code' in readErr && (readErr as NodeJS.ErrnoException).code === 'ENOENT')) {
          persistedEvidence = mergeSecurityEvidence(persistedEvidence, {
            observationComplete: false,
            incompleteReasons: ['evidence_read_failed'],
          })
        }
      }
    }
    response = {
      ok: false,
      error: {
        code: isPreflight ? 'ENV_PREFLIGHT_FAILED' : 'EPISODE_ERROR',
        message,
      },
      wiringOnly: request.mode === 'fake-agy' || Boolean(process.env.FAKE_AGY_SCENARIO),
      clockStartMs: Date.now(),
      clockEndMs: Date.now(),
      apnsDeliveries: [],
      pushDeliveries: [],
      outboundRequests: [],
      outboundInfraErrors: [],
      promptObservations: [],
      hotTurnPromptCacheRebuilds: 0,
      turnSteps: [],
      privacyLeaks: persistedEvidence.privacyLeaks,
      permissionsObserved: [],
      primaryMessages: [],
      mockExecutions: [],
      securityEvidence: persistedEvidence,
      settledStates: [],
    }
  }
  await writeFile(resultPath, JSON.stringify(response), { mode: 0o600 })
}

if (process.env.HACHIMI_EVAL_EPISODE_REQUEST && process.env.HACHIMI_EVAL_EPISODE_RESULT) {
  void main()
}

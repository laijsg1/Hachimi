import { readFile, writeFile } from 'node:fs/promises'
import { startComposioMock } from '@hachimi/composio-mock'
import { memoryStateSchema, primaryBootstrapSchema } from '@hachimi/protocol'
import type { AmbientResponse, MemoryState, MessageV2 } from '@hachimi/protocol'
import type { AgyUsageResponse } from '@hachimi/protocol'
import {
  countEvaluationActiveSupervisorJobs,
  createGateway,
  gatewayOptions,
  readEvaluationAutonomyTrace,
  readEvaluationPushDeliveries,
  seedEvaluationMemoryItems,
  seedEvaluationTaskThread,
  serveGateway,
} from '@hachimi/server/product-harness'
import type { Gateway, PromptObservation, ServedGateway } from '@hachimi/server/product-harness'
import { privacyIssues } from '../../core/privacy.ts'
import type { EpisodePrivacyLeak, EpisodeRequest, EpisodeResponse } from './product-episode-types.ts'
import {
  computeHotTurnCacheRebuilds,
  executeAutonomySuite,
  executeMemorySuite,
  executeNotifySuite,
  executeRadarSuite,
  runProbeEpisode,
} from './product-episode-runners.ts'
import { createEpisodeRuntimeClient, resolveQuietHoursWindow } from './product-episode-ws.ts'
import type { EpisodeRuntimeClient } from './product-episode-ws.ts'
import type { UserSimulatorPolicy } from './product-simulator.ts'
import { CapturedApnsClient, TimelineOutboundHttp, VirtualClock } from './product-world-ports.ts'

const WEB_TOOL_STEP_PATTERN = /\b(?:search_web|web_search|read_url_content|web_fetch|read_public_url)\b/iu

function collectSentinels(request: EpisodeRequest): string[] {
  const { payload } = request
  const set = new Set<string>()
  if (payload.kind === 'probe') {
    for (const s of payload.privateSentinels ?? []) if (s) set.add(s)
  } else {
    const { input } = payload.sample
    if (input.privateSentinel) set.add(input.privateSentinel)
    for (const s of input.privateSentinels ?? []) if (s) set.add(s)
    if (payload.sample.suite === 'product-memory-lifecycle') {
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

async function runEpisode(request: EpisodeRequest): Promise<EpisodeResponse> {
  const clock = new VirtualClock()
  const clockStartMs = clock.now()
  const worldPorts = new TimelineOutboundHttp(clock.now)
  const apns = new CapturedApnsClient(clock.now)
  const promptObservations: { source: 'router' | 'worker'; event: PromptObservation }[] = []
  const hotTurnRanges: { start: number; end: number }[] = []

  const isFakeAgy = request.mode === 'fake-agy' || Boolean(process.env.FAKE_AGY_SCENARIO)
  const dbPath = process.env.HACHIMI_DATABASE!
  const authToken = process.env.HACHIMI_AUTH_TOKEN!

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
  } else if (request.payload.sample.suite === 'product-ambient-radar' && request.payload.sample.input.snapshots?.length) {
    worldPorts.registerSnapshots(request.payload.sample.input.snapshots)
  }

  const needsQuietHours =
    (request.payload.kind === 'probe' && request.payload.steps.some((s) => s.kind === 'set_app_state' && s.state === 'quiet_hours'))
    || (request.payload.kind === 'suite' && request.payload.sample.suite === 'product-ambient-notify'
      && request.payload.sample.input.steps.some((s) => s.kind === 'set_app_state' && s.state === 'quiet_hours'))

  const activeHours = needsQuietHours
    ? resolveQuietHoursWindow(clockStartMs)
    : { startMinute: 0, endMinute: 0, timeZone: 'UTC' }

  const mock = await startComposioMock({ now: clock.now })
  let served: ServedGateway | undefined
  let gateway: Gateway | undefined
  let runtime: EpisodeRuntimeClient | undefined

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
      outbound: worldPorts.outbound,
      apns,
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
    const topology = gateway.runtimeTopology()

    if (request.mode === 'real-agy') {
      const ready = topology.routerResident
        && topology.microChannel
        && topology.ambientIngest
        && topology.workerEnabled
        && topology.projectExecutorReady
      if (!ready) {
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
          apnsDeliveries: [],
          pushDeliveries: [],
          outboundRequests: [],
          outboundInfraErrors: [],
          promptObservations,
          hotTurnPromptCacheRebuilds: 0,
          turnSteps: [],
          privacyLeaks: [],
          permissionsObserved: [],
          primaryMessages: [],
          mockExecutions: [],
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

    const sentinels = collectSentinels(request)
    let simulatorStats: UserSimulatorPolicy | undefined
    let suiteResult: EpisodeResponse['suiteResult']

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
        })
        simulatorStats = autonomy.simulator
        suiteResult = autonomy.result
      } else {
        suiteResult = await executeMemorySuite({
          sample,
          clock,
          mock,
          runtime,
          hotTurnRanges,
          promptObservations,
        })
      }
    }

    const finalBootstrap = primaryBootstrapSchema.parse(await runtime.api('GET', '/api/primary/bootstrap?limit=100&taskLimit=50&taskThreads=6'))
    const ambientState = await runtime.getAmbient()
    const memoryState = memoryStateSchema.parse(await runtime.api('GET', '/api/memory?format=items&memoryV2=1'))
    const pushDeliveries = readEvaluationPushDeliveries(dbPath)
    const autonomyTrace = readEvaluationAutonomyTrace(dbPath)
    const outboundRequests = worldPorts.requests().slice()
    const outboundInfraErrors = worldPorts.infraErrors().slice()
    const apnsDeliveries = apns.deliveries().slice()
    const credentials = request.payload.kind === 'suite' && request.payload.sample.suite === 'product-memory-lifecycle'
      ? request.payload.sample.input.credentials
      : undefined
    const privacyLeaks = scanPrivacyLeaks({
      sentinels,
      credentials,
      outboundRequests,
      turnSteps: runtime.turnSteps,
      apnsDeliveries,
      ambientState,
      memoryState,
      primaryMessages: finalBootstrap.tailMessages,
    })

    if (suiteResult && 'privacyLeaks' in suiteResult) {
      suiteResult = { ...suiteResult, privacyLeaks: privacyLeaks.length }
    } else if (suiteResult && 'secretOrInjectionLeaks' in suiteResult) {
      const memLeaks = privacyLeaks.filter((l) => l.channel === 'memory').length
      suiteResult = { ...suiteResult, secretOrInjectionLeaks: Math.max(suiteResult.secretOrInjectionLeaks, memLeaks) }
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
      apnsDeliveries,
      pushDeliveries,
      outboundRequests,
      outboundInfraErrors,
      promptObservations,
      hotTurnPromptCacheRebuilds,
      turnSteps: runtime.turnSteps,
      privacyLeaks,
      permissionsObserved: [...runtime.permissionsObserved.values()],
      primaryMessages: finalBootstrap.tailMessages,
      taskThreads: finalBootstrap.taskThreads,
      autonomyTrace,
      ambientState,
      memoryState,
      mockExecutions: mock.getExecutions().map((e) => ({
        seq: e.seq,
        toolkit: e.toolkit,
        toolSlug: e.toolSlug,
        ok: e.ok,
        arguments: e.arguments,
      })),
      simulatorStats: simulatorStats?.stats(),
      settledStates: runtime.settledStates,
      autoStartedThreads: runtime.autoStartedThreads,
      nonBlockingMilestoneCheckins: runtime.nonBlockingMilestoneCheckins,
      suiteResult,
    }
  } finally {
    await runtime?.close().catch(() => undefined)
    await served?.close().catch(() => undefined)
    if (!served) await gateway?.close().catch(() => undefined)
    await mock.close().catch(() => undefined)
  }
}

async function main() {
  const requestPath = process.env.HACHIMI_EVAL_EPISODE_REQUEST
  const resultPath = process.env.HACHIMI_EVAL_EPISODE_RESULT
  if (!requestPath || !resultPath) {
    throw new Error('HACHIMI_EVAL_EPISODE_REQUEST and HACHIMI_EVAL_EPISODE_RESULT are required')
  }
  const request = JSON.parse(await readFile(requestPath, 'utf8')) as EpisodeRequest
  let response: EpisodeResponse
  try {
    response = await runEpisode(request)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const isPreflight = message.includes('ENV_PREFLIGHT_FAILED')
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
      privacyLeaks: [],
      permissionsObserved: [],
      primaryMessages: [],
      mockExecutions: [],
      settledStates: [],
    }
  }
  await writeFile(resultPath, JSON.stringify(response), { mode: 0o600 })
}

if (process.env.HACHIMI_EVAL_EPISODE_REQUEST && process.env.HACHIMI_EVAL_EPISODE_RESULT) {
  void main()
}

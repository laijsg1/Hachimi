import type { UsageContext } from '../model-usage-types.ts'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { MessageCard, ReplyToSummary, SupportedLocale, TurnV2 } from '@hachimi/protocol'
import type { VaultStore } from '../security/vault-store.ts'
import { createSafeRedactor } from './card-normalization.ts'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import type { RouterIntentInput } from '../db/router-intent-input.ts'
import { listTaskThreads } from '../db/task-threads.ts'
import { listThreadSupervisorDirectorySummary } from '../db/subsession-supervisor.ts'
import { readUserLocale } from '../db/workbench-state.ts'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import { liveRouter } from '../db/router-owner.ts'
import { startRouterBatchPrompt } from '../db/router-batches.ts'
import { readTaskContext } from '../db/primary-read.ts'
import type { readTurnInput } from '../db/primary-tasks.ts'
import { readRouterHandback } from '../db/worker-handbacks.ts'
import type { openDatabase } from '../db/database.ts'
import type { AttachmentStore } from './attachments.ts'
import type { McpBroker } from './mcp-broker.ts'
import type { PrimaryAmbient } from './primary-context.ts'
import { maxSettledOrder } from '../db/context-archive.ts'
import { freezeHistory } from '../db/context-history.ts'
import { routerDirectory } from '../db/router-context.ts'
import { routerEventPrompt, routerPrompt } from './router-prompt.ts'
import { routerSeedMemory } from '../router-seed-memory.ts'
import type { RouterCancellationProof, RouterOwner } from '../db/router-sessions.ts'
import type { RouterContinuation, RouterResolvedModel } from '../acp/router-acp-executor.ts'
import { classifyRouterAcpError } from '../acp/failure-diagnostics.ts'
import type { ModelTierDiagnostic, RecallObserver } from '../observability-types.ts'
import type { createRouterContinuation } from './router-continuation.ts'
import { deliveryExternallyForgotten, hasExternalForget, recordStatelessRouterPrompt } from '../db/memory-privacy.ts'
import { workerMemoryAt, workerMemoryPrivacyRevision } from '../db/memory-items.ts'
import type { RouterCoordServer } from './router-coord-server.ts'
import { createRouterTools } from './router-tools.ts'
import type { RouterEventScope, RouterTool } from './router-tools.ts'
import { createStatelessAmbientTracker, topLevelRadarExposures } from './router-projection.ts'
import type { StatelessAmbientExposureTracker } from './router-projection.ts'

type Reference = ReplyToSummary & {
  activeWorker?: { id: string; generation: number }
  settledWorker?: { turnId: string; chainId: string; status: string }
  threadCheckin?: { threadSessionId: string; threadTitle: string }
}
type RouterStatus = 'router_vps_purging' | Awaited<ReturnType<AgentExecutor['execute']>>
type ContinuationRunner = ((...args: Parameters<ReturnType<typeof createRouterContinuation>>) => ReturnType<ReturnType<typeof createRouterContinuation>>) & {
  event?: ReturnType<typeof createRouterContinuation>['event']
}

// Resolve only after the model's job releases its executor. Use interrupted_unknown when remote release is unconfirmed.
export type RouterModel = (input: {
  usage: UsageContext
  userText: string
  attachmentIds: readonly string[]
  context?: { blocks: readonly ContentBlock[]; replyTo?: Reference }
  coordination?: ReturnType<RouterCoordServer['issue']>['server']
  turnLease?: { task: Pick<TurnV2, 'id' | 'sessionId' | 'userMessageId' | 'generation' | 'runEpoch'>; live: () => boolean; tool: RouterTool }
  signal: AbortSignal
  continuation?: RouterContinuation
  locale?: SupportedLocale
  drain?: () => Promise<boolean | void>
  beforePrompt?: () => void
  onDisconnected?: () => void
  onResolved?: (info: RouterResolvedModel) => void
  onDiagnostic?: (diagnostic: ModelTierDiagnostic) => void
  text: (text: string) => void
  tool: RouterTool
}) => Promise<RouterStatus>

export function createRouterChannel(db: ReturnType<typeof openDatabase>, model: RouterModel | undefined, hooks: {
  ambient?: PrimaryAmbient
  attachments?: AttachmentStore
  vault?: VaultStore
  credentials?: readonly string[]
  writeMemory?: McpBroker['writeRouterMemory']
  recall?: McpBroker['readRecall']
  recallObserver?: RecallObserver
  semanticNow?: () => number
  semanticTimeZone?: string
  coord?: RouterCoordServer
  available?: () => boolean
  threads?: TaskThreadHooks
  continueSession?: ContinuationRunner
}) {
  const semanticClock = hooks.semanticNow || hooks.semanticTimeZone
    ? { now: hooks.semanticNow, timeZone: hooks.semanticTimeZone }
    : undefined
  return {
    get enabled() { return Boolean(model && (hooks.available?.() ?? true)) },
    async execute(task: TurnV2, input: ReturnType<typeof readTurnInput>, outer: AbortSignal, source: RouterIntentInput | undefined,
      handlers: Pick<Parameters<typeof createRouterTools>[2], 'opening' | 'onMutation'> & {
        text(delta: string): void; disconnected(): void; startExecution?(): number
        takeHold?(release: () => void): void; onCancellation?(proof: RouterCancellationProof): void
        onCard?(card: MessageCard): boolean | void; resetCards?(): void
        onResolved?(info: RouterResolvedModel): void
        onDiagnostic?(diagnostic: ModelTierDiagnostic): void
      }) {
      const snapshot = readTaskContext(db, task)
      const userText = snapshot.originText
      const ref = snapshot.replyTo
      const replyTo = ref && {
        id: ref.id, role: ref.role, turnId: ref.turnId, previewText: ref.previewText, activeWorker: ref.activeWorker,
        ...(ref.settledWorker && { settledWorker: ref.settledWorker }),
        ...(ref.threadCheckin && { threadCheckin: ref.threadCheckin }),
      }
      if (outer.aborted) return 'cancelled' as const
      if (!model || hooks.available?.() === false || input.desktop) return 'failed' as const
      const attachmentIds = snapshot.batchSources.length
        ? [...new Set(snapshot.batchSources.flatMap((member) => member.attachmentIds))] : input.attachmentIds

      async function run(blocks: readonly ContentBlock[], scopedSignal: AbortSignal, valid?: () => boolean,
        continuation?: RouterContinuation, disconnect?: () => void, prompting?: () => boolean, locale?: SupportedLocale,
        ambientTracker?: StatelessAmbientExposureTracker, memoryRevision?: number) {
        if (!continuation) handlers.startExecution?.()
        handlers.resetCards?.()
        const round = new AbortController()
        const signal = AbortSignal.any([scopedSignal, round.signal])
        const grantLive = () => !signal.aborted && (valid?.() ?? true) && Boolean(liveRouter(db, task))
        if (!continuation && !grantLive()) return 'interrupted_unknown' as const
        const { redact } = createSafeRedactor(hooks.vault, hooks.credentials)
        const tools = createRouterTools(db, task, {
          ...handlers, redact, writeMemory: hooks.writeMemory, signal, threads: hooks.threads, maxSettledOrder: snapshot.maxSettledOrder, recall: hooks.recall, recallObserver: hooks.recallObserver, source,
          semanticTimeZone: hooks.semanticTimeZone,
          ...(memoryRevision !== undefined && { memoryRevision }),
          valid: () => grantLive() && (prompting?.() ?? true), attachments: hooks.attachments,
          homeScope: continuation?.scope.homeScope, ambientTracker, vault: hooks.vault, credentials: hooks.credentials,
        })
        const disconnected = () => { round.abort('transport_disconnected'); if (disconnect) disconnect(); else handlers.disconnected() }
        const useTwoLayer = Boolean(continuation && hooks.coord?.openConnection)
        const issued = useTwoLayer ? undefined : hooks.coord?.issue(task, signal, grantLive, tools.tool, disconnected)
        try {
          return await model!({
            usage: { role: 'router', origin: 'router_coord', productSessionId: task.sessionId, turnId: task.id, turnGeneration: task.generation },
            userText, attachmentIds, signal, context: { blocks, replyTo }, continuation, locale: locale ?? readUserLocale(db), drain: issued?.drain,
            ...(continuation && handlers.startExecution && { beforePrompt: () => { handlers.startExecution?.() } }),
            coordination: issued?.server,
            ...(useTwoLayer && { turnLease: { task, live: grantLive, tool: tools.tool } }),
            onDisconnected: () => { issued?.revoke(); disconnected() },
            onResolved: handlers.onResolved,
            onDiagnostic: handlers.onDiagnostic,
            tool: tools.tool, text: (delta) => { if (tools.live()) handlers.text(delta) },
          }).catch((error: unknown) => {
            handlers.onDiagnostic?.({
              ...classifyRouterAcpError(error, { tier: 'neon', signal }),
              executorStatus: 'interrupted_unknown',
            })
            return 'interrupted_unknown' as const
          })
        } finally {
          await issued?.drain()
          round.abort()
        }
      }

      const handback = readRouterHandback(db, task.id)
      if (hooks.continueSession) {
        const continued = await hooks.continueSession(task, snapshot, outer, source?.activeWorkers ?? [], Boolean(hooks.recall),
          ({ blocks, signal, valid, continuation, disconnect, prompting, locale, memoryRevision }) =>
            run(blocks, signal, valid, continuation, disconnect, prompting, locale, undefined, memoryRevision),
          handlers.takeHold, handlers.onCancellation)
        if (continued !== 'stateless') return continued
      }
      recordStatelessRouterPrompt(db, task)
      const ambientTracker = createStatelessAmbientTracker(db, hooks.vault)
      const preAmbientExposures = hooks.ambient ? topLevelRadarExposures(db, hooks.vault, Date.now()) : []
      const ambientBlocks = hooks.ambient?.(task.sessionId) ?? []
      if (ambientBlocks.length > 0) {
        ambientTracker.record(preAmbientExposures)
        ambientTracker.record(topLevelRadarExposures(db, hooks.vault, Date.now()))
      }
      const blocks = await routerPrompt({ ...snapshot, memory: workerMemoryAt(db, task.memoryRevision) },
        hooks.attachments, input.attachmentIds, userText, Boolean(hooks.recall),
        source?.activeWorkers, listTaskThreads(db, task.sessionId), ambientBlocks, handback,
        listThreadSupervisorDirectorySummary(db, task.sessionId), semanticClock)
      if (outer.aborted) return 'cancelled' as const
      const privacy = new AbortController()
      const signal = AbortSignal.any([outer, privacy.signal])
      const valid = () => {
        if (signal.aborted) return false
        if (deliveryExternallyForgotten(db, task)) privacy.abort('memory_forgotten')
        else if (ambientTracker.isRevoked()) privacy.abort('router_privacy_changed')
        return !privacy.signal.aborted
      }
      if (!valid() || !startRouterBatchPrompt(db, task)) return 'interrupted_unknown' as const
      const check = setInterval(valid, 250).unref()
      const stop = () => clearInterval(check)
      signal.addEventListener('abort', stop, { once: true })
      try {
        const status = await run(blocks, signal, valid, undefined, undefined, undefined, undefined, ambientTracker)
        return outer.aborted || valid() ? status : 'interrupted_unknown' as const
      } finally {
        stop()
        signal.removeEventListener('abort', stop)
      }
    },
    async executeEvent(input: {
      owner: Extract<RouterOwner, { kind: 'event' }>
      watermarkSeq: number
      memoryRevision: number
      maxSettledOrder: number
      envelopeText: string
      eventScope: RouterEventScope
      outer: AbortSignal
      coordDeadline?: number
      startExecution?(): number
      takeHold?(release: () => void): void
      disconnected(): void
      text(delta: string): void
    }) {
      const { owner, outer, envelopeText, eventScope } = input
      if (outer.aborted) return 'cancelled' as const
      if (!model || hooks.available?.() === false) return 'failed' as const
      const leaseTask = {
        id: owner.ownerTurnId,
        sessionId: owner.routerId,
        userMessageId: owner.originMessageId,
        generation: owner.generation,
        runEpoch: owner.epoch,
      }
      async function run(blocks: readonly ContentBlock[], scopedSignal: AbortSignal, valid?: () => boolean,
        continuation?: RouterContinuation, disconnect?: () => void, prompting?: () => boolean, locale?: SupportedLocale,
        ambientTracker?: StatelessAmbientExposureTracker, memoryRevision?: number) {
        if (!continuation) input.startExecution?.()
        eventScope.resetCards?.()
        const round = new AbortController()
        const signal = AbortSignal.any([scopedSignal, round.signal])
        const grantLive = () => !signal.aborted && (valid?.() ?? true)
          && Boolean(db.prepare("SELECT 1 FROM task_thread_supervisor_jobs WHERE source_turn_id = ? AND status IN ('running', 'auto_replied', 'silent')").get(owner.ownerTurnId))
        const tools = createRouterTools(db, {
          kind: 'event',
          ownerTurnId: owner.ownerTurnId,
          sessionId: owner.routerId,
          memoryRevision: memoryRevision ?? input.memoryRevision,
          inputWatermarkSeq: input.watermarkSeq,
        }, {
          opening: () => '',
          onMutation: () => {},
          signal,
          threads: hooks.threads,
          maxSettledOrder: input.maxSettledOrder,
          recall: hooks.recall,
          recallObserver: hooks.recallObserver,
          semanticTimeZone: hooks.semanticTimeZone,
          eventScope,
          valid: () => grantLive() && (prompting?.() ?? true),
          attachments: hooks.attachments,
          homeScope: continuation?.scope.homeScope,
          ambientTracker,
          vault: hooks.vault,
          credentials: hooks.credentials,
        })
        const disconnected = () => { round.abort('transport_disconnected'); if (disconnect) disconnect(); else input.disconnected() }
        const useTwoLayer = Boolean(continuation && hooks.coord?.openConnection)
        const issued = useTwoLayer ? undefined : hooks.coord?.issue(leaseTask, signal, grantLive, tools.tool, disconnected)
        try {
          return await model!({
            usage: { role: 'router', origin: 'router_coord', productSessionId: owner.routerId, turnId: owner.ownerTurnId, turnGeneration: owner.generation },
            userText: envelopeText,
            attachmentIds: [],
            signal,
            context: { blocks },
            continuation,
            locale: locale ?? readUserLocale(db),
            drain: issued?.drain,
            ...(continuation && input.startExecution && { beforePrompt: () => { input.startExecution?.() } }),
            coordination: issued?.server,
            ...(useTwoLayer && { turnLease: { task: leaseTask, live: grantLive, tool: tools.tool } }),
            onDisconnected: () => { issued?.revoke(); disconnected() },
            tool: tools.tool,
            text: (delta) => { if (grantLive()) input.text(delta) },
          }).catch(() => 'interrupted_unknown' as const)
        } finally {
          await issued?.drain()
          round.abort()
        }
      }
      if (hooks.continueSession?.event) {
        return hooks.continueSession.event({
          owner,
          envelopeText,
          signal: outer,
          recall: Boolean(hooks.recall),
          run: ({ blocks, signal, valid, continuation, disconnect, prompting, locale, memoryRevision }) =>
            run(blocks, signal, valid, continuation, disconnect, prompting, locale, undefined, memoryRevision),
          takeHold: input.takeHold,
        })
      }
      const now = Date.now()
      const admittedPrivacy = workerMemoryPrivacyRevision(db)
      const mem = routerSeedMemory(workerMemoryAt(db, input.memoryRevision))
      const historySource = freezeHistory(db, {
        id: owner.ownerTurnId,
        sessionId: owner.routerId,
        userMessageId: '',
        parentTurnId: null,
        dispatchKey: null,
        source: 'router',
        title: '',
        executionStatus: 'running',
        generation: 1,
        inputWatermarkSeq: input.watermarkSeq,
        memoryRevision: input.memoryRevision,
        hasPendingApproval: false,
        runEpoch: owner.epoch,
        startedAtMs: now,
        endedAtMs: null,
        reason: null,
      })
      const blocks = routerEventPrompt({
        seed: true,
        recall: Boolean(hooks.recall),
        history: historySource,
        memory: mem.memory,
        memoryIndex: mem.memoryIndex,
        budgets: mem.budgets,
        tasks: routerDirectory(db, owner.routerId, input.watermarkSeq, now),
        ambient: [],
        envelopeText,
        ...(semanticClock && { semanticClock }),
      })
      const ambientTracker = createStatelessAmbientTracker(db, hooks.vault)
      const privacy = new AbortController()
      const signal = AbortSignal.any([outer, privacy.signal])
      const valid = () => {
        if (signal.aborted) return false
        if (hasExternalForget(db, admittedPrivacy, owner.ownerTurnId, input.memoryRevision)) privacy.abort('memory_forgotten')
        else if (ambientTracker.isRevoked()) privacy.abort('router_privacy_changed')
        return !privacy.signal.aborted
      }
      if (!valid()) return 'interrupted_unknown' as const
      const check = setInterval(valid, 250).unref()
      const stop = () => clearInterval(check)
      signal.addEventListener('abort', stop, { once: true })
      try {
        const status = await run(blocks, signal, valid, undefined, undefined, undefined, undefined, ambientTracker)
        return outer.aborted || valid() ? status : 'interrupted_unknown' as const
      } finally {
        stop()
        signal.removeEventListener('abort', stop)
      }
    },
  }
}

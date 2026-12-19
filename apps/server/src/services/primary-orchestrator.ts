import { deliveryExternallyForgotten } from '../db/memory-privacy.ts'
import { saveTurnSteps } from '../db/turn-steps.ts'
import { createThreadAutoCompact } from './thread-auto-compact.ts'
import { finishTurnStream } from './turn-stream.ts'
import {
  canCompleteAppendedWorker, canCompleteAutoDeliveredWorker, completeAppendedWorker, completeAutoDeliveredWorker,
  countUnknownOperations, formatTargetSuffix, formatUncertainReason, hasActivePendingPermission,
  hasExpiredPermission, hasUnknownOperation, stalledTasks, summarizeUnknownOperations,
  workerExtendedSilenceTimeoutMs, workerStaleAfterTextGraceMs, workerWatchdogTimeoutMs,
} from '../db/steering.ts'
import type { StaleBackgroundClassifier, WorkerAttemptMonitor } from './worker-attempt-events.ts'
import { createRouterContinuation } from './router-continuation.ts'
import type { RouterCachePlatform } from './router-continuation.ts'
import type { CardRespondRequest, MessageV2, SessionConfig, PermissionRequest, PrimaryMessageRequest, TurnV2 } from '@hachimi/protocol'
import type { SessionOffer } from '../acp/session-config.ts'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import type { openDatabase } from '../db/database.ts'
import { consumeTakeoverWaitAndEnqueue } from '../db/desktop-takeover.ts'
import { desktopTakeoverSchemaAvailable, expireStaleTakeoverWaits, listActiveTakeoverWaits } from '../db/desktop-takeover.ts'
import type { PendingDesktopTakeover } from '../db/desktop-takeover.ts'
import { isRouterControlCommand } from '../router-control.ts'
import { finishInterruptedRouterCheck } from '../db/router-verification-commit.ts'
import { admitPrimaryMessage } from '../db/primary-admission.ts'
import { completeTask, findTask, readTurnInput } from '../db/primary-tasks.ts'
import { findTaskThread } from '../db/task-threads.ts'
import { routineIdForTurn } from '../db/routines.ts'
import { getSession, getSnapshot } from '../db/sessions.ts'
import { pruneModelCapabilities, readModelCapability } from '../db/model-capabilities.ts'
import { readSessionConfig, saveSessionConfig } from '../db/workbench-state.ts'
import { activeModelConfig } from '../model-catalog.ts'
import { AdaptiveModelRouter, seededRandom } from './adaptive-model-router.ts'
import type { AttachmentStore } from './attachments.ts'
import { maxPromptBytes } from './attachments.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { MemoryBudget } from './memory-budget.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import { primaryAmbientContext } from './primary-context.ts'
import { createPrimaryRouter, defaultRouterPreparationMs } from './primary-router.ts'
import { createPrimaryScheduler } from './primary-scheduler.ts'
import type { RouterCoordServer } from './router-coord-server.ts'
import type { RouterIntentVerifier } from './router-intent-guard.ts'
import { createPrimaryWorker, friendlyFailureReason } from './primary-worker.ts'
import { settleWorkerHandback } from './worker-handback-settlement.ts'
import type { RouterModel } from './router-channel.ts'
import { createSteerCoordinator } from './steer-coordinator.ts'
import type { CancellationResult } from './steer-coordinator.ts'
import { createCommandWaits } from './command-wait.ts'
import type { WaitLaunch } from '../acp/wait-command.ts'
import { createWatchdog } from './watchdog.ts'
import type { McpBroker, WorkerBrokerAccess } from './mcp-broker.ts'
import { BrokerError } from './broker-http.ts'
import { WorkbenchError } from './workbench-error.ts'
import type { FailureDiagnosticObserver, MemoryPipelineObserver, ModelTierDiagnostic, RecallObserver } from '../observability-types.ts'
import { observeFailureDiagnostic } from '../observability-types.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import { createMemoryCoordinator } from './memory-coordinator.ts'
import { MemoryModelUnavailable } from './memory-reviewer.ts'
import { isOwnedTaskThread } from '../db/subsession-supervisor.ts'
import { createSubsessionSupervisor } from './subsession-supervisor.ts'
import { respondToCard } from './card-responses.ts'

type Context = {
  launchWait?: WaitLaunch
  db: ReturnType<typeof openDatabase>
  sessionId: string
  epoch: string
  events: GatewayEvents
  permissions: PermissionCoordinator
  shutdown: AbortSignal
  desktop?: DesktopLease
  desktopBridge?: DesktopMcpBridge
  desktopAutomationEnabled: boolean
  workspace: string
  attachments: AttachmentStore
  executor: AgentExecutor
  desktopExecutor?: AgentExecutor
  permissionLifetimeMs?: number
  routinePermissionLifetimeMs?: number
  memoryChannel?: ModelTierChannel
  permissionChannel?: Pick<ModelTierChannel, 'infer'>
  routingChannel?: ModelTierChannel
  memoryCredentials?: readonly string[]
  vault?: VaultStore
  routerModel?: RouterModel
  routerCachePlatform?: RouterCachePlatform
  routerAvailable?: () => boolean
  routerCoord?: RouterCoordServer
  routerIntentVerifier?: RouterIntentVerifier
  routerDeadlineMs?: number
  budget: MemoryBudget
  defaultModel?: string
  workerEnabled: boolean
  scopedReports?: boolean
  sessionCache?: Parameters<typeof createPrimaryWorker>[0]['sessionCache']
  fake: boolean
  deterministicRouting?: boolean
  wakeOutbox: () => void
  broker?: McpBroker
  threadHooks?: TaskThreadHooks
  projectExecution?: Parameters<typeof createPrimaryWorker>[0]['projectExecution']
  projectExecutor?: AgentExecutor
  workerBrokerAccess?: (task: TurnV2) => WorkerBrokerAccess
  workerWatchdogTimeoutMs?: number
  workerExtendedSilenceTimeoutMs?: number
  workerStaleAfterTextGraceMs?: number
  classifyStaleBackgroundReply?: StaleBackgroundClassifier
  now?: () => number
  semanticNow?: () => number
  semanticTimeZone?: string
  onAmbientChanged?: () => void
  recallObserver?: RecallObserver
  failureObserver?: FailureDiagnosticObserver
  memoryPipelineObserver?: MemoryPipelineObserver
}

export function createPrimaryOrchestrator(ctx: Context) {
  const { db, sessionId, epoch, events, shutdown } = ctx
  const nowFn = ctx.now ?? Date.now
  const watchdogTimeoutMs = ctx.workerWatchdogTimeoutMs ?? workerWatchdogTimeoutMs
  const extendedSilenceTimeoutMs = ctx.workerExtendedSilenceTimeoutMs ?? workerExtendedSilenceTimeoutMs
  const staleAfterTextGraceMs = ctx.workerStaleAfterTextGraceMs ?? workerStaleAfterTextGraceMs
  const attemptDeadlines = new Map<string, () => number | undefined>()
  const attemptMonitors = new Map<string, WorkerAttemptMonitor>()
  let lastViewedAt = 0
  const stopTrackingViews = events.onSessionViewed(() => { lastViewedAt = nowFn() })
  const memory = ctx.vault && ctx.memoryChannel && createMemoryCoordinator(db, {
    vault: ctx.vault, channel: ctx.memoryChannel, credentials: ctx.memoryCredentials, shutdown,
    now: nowFn, semanticNow: ctx.semanticNow, semanticTimeZone: ctx.semanticTimeZone, failureObserver: ctx.failureObserver,
    memoryPipelineObserver: ctx.memoryPipelineObserver,
    onAmbientChanged: () => {
      ctx.onAmbientChanged?.()
      ctx.sessionCache?.contextChanged()
      events.persistent({ type: 'ambient.updated' })
    },
    onPrivacyChanged: () => {
      ctx.sessionCache?.contextChanged()
    },
    isIdle: () => ctx.budget.isIdle() && nowFn() - lastViewedAt >= 900_000, publish(state) {
      ctx.sessionCache?.contextChanged()
      events.persistent({ type: 'memory.updated', memory: state })
    },
  })
  const { budget } = ctx
  let lastLegacyTurn = ''
  let lastSessionUpdate = -1
  let lastCatalogObservedAtMs = 0
  let knownActiveWaits = ctx.desktop && desktopTakeoverSchemaAvailable(db) ? listActiveTakeoverWaits(db).length : 0

  function timeline(message: MessageV2) {
    events.persistent({ type: 'message.created', message })
    if (message.sessionId !== sessionId) {
      ctx.threadHooks?.publish(message.sessionId)
      return
    }
    const session = getSession(db, sessionId)
    if (session && session.updatedAtMs !== lastSessionUpdate) {
      lastSessionUpdate = session.updatedAtMs
      events.persistent({ type: 'session.updated', session })
    }
  }

  function project() {
    const now = nowFn()
    const snapshot = getSnapshot(db, sessionId, now, epoch)
    const turn = snapshot?.turn
    const approval = snapshot?.pendingPermissions[0]
    if (turn) {
      const key = JSON.stringify([turn.id, turn.executionStatus, approval?.id])
      if (key === lastLegacyTurn) return
      lastLegacyTurn = key
      events.persistent({ type: 'turn.updated', turn }, 1)
      if (approval) events.dot(sessionId, { status: 'awaiting_permission', turnId: approval.turnId, permissionId: approval.id }, 1)
      else if (turn.executionStatus === 'running') {
        events.dot(sessionId, { status: 'working', label: '正在后台处理中…', turnId: turn.id,
          elapsedMs: Math.max(0, now - turn.startedAtMs) }, 1)
      } else if (turn.executionStatus === 'failed') {
        events.dot(sessionId, { status: 'failed', turnId: turn.id, reason: turn.reason ?? '任务未能完成' }, 1)
      } else events.dot(sessionId, { status: turn.executionStatus, turnId: turn.id }, 1)
    }
  }

  function publish(task: TurnV2) {
    events.persistent({ type: 'task.updated', task })
    if (task.source === 'routine') {
      const routineId = routineIdForTurn(db, task.id)
      if (routineId) events.persistent({ type: 'routine.updated', routineId })
    }
    if (task.sessionId === sessionId) project()
    else ctx.threadHooks?.publish(task.sessionId)
    if (ctx.desktop && knownActiveWaits > 0 && task.source === 'worker' && task.executionStatus === 'queued') {
      const nextCount = listActiveTakeoverWaits(db).length
      if (nextCount !== knownActiveWaits) {
        knownActiveWaits = nextCount
        ctx.desktop.notifyWaitsChanged()
      }
    }
    wake()
  }

  function settled(result: CancellationResult & { completionNotice?: MessageV2; waitsSuperseded?: boolean }) {
    for (const permission of result.permissions) ctx.permissions.publish(permission)
    if (result.message) timeline(result.message)
    if (result.completionNotice) timeline(result.completionNotice)
    publish(result.task)
    if ('successor' in result && result.successor) publish(result.successor)
    if (result.waitsSuperseded) {
      knownActiveWaits = ctx.desktop ? listActiveTakeoverWaits(db).length : 0
      ctx.desktop?.notifyWaitsChanged()
    }
    ctx.wakeOutbox()
    supervisor.wake(result.task)
    memory?.wake()
  }

  const steering = createSteerCoordinator({ db, sessionId, epoch, permissions: ctx.permissions, publish, settled })
  const ambient = primaryAmbientContext(db, ctx.vault, ctx.memoryCredentials, nowFn)
  const routerPreparationMs = ctx.routerCachePlatform
    ? Math.max(defaultRouterPreparationMs, (ctx.sessionCache?.routerLimits.compactTimeoutMs ?? 30_000) + 5_000)
    : undefined
  let router!: ReturnType<typeof createPrimaryRouter>
  router = createPrimaryRouter(db, ctx.routerModel, {
    ambient,
    preparationMs: routerPreparationMs,
    discardResident: ctx.sessionCache?.invalidateResidents,
    continueSession: ctx.routerCachePlatform && ctx.sessionCache ? createRouterContinuation(db, {
      nudgeMemory: memory?.nudge, cache: ctx.sessionCache, platform: ctx.routerCachePlatform, vault: ctx.vault, credentials: ctx.memoryCredentials, attachments: ctx.attachments,
      readCatchup: (id) => router.readCatchup(id),
      consumeCatchup: (id, items) => router.consumeCatchup(id, items),
      semanticNow: ctx.semanticNow, semanticTimeZone: ctx.semanticTimeZone, now: nowFn,
    }) : undefined,
    publish, timeline, settled, steering, events, attachments: ctx.attachments, vault: ctx.vault, credentials: ctx.memoryCredentials, recall: ctx.broker?.readRecall, recallObserver: ctx.recallObserver, writeMemory: ctx.broker?.writeRouterMemory,
    failureObserver: ctx.failureObserver, semanticNow: ctx.semanticNow, semanticTimeZone: ctx.semanticTimeZone,
    coord: ctx.routerCoord, available: ctx.routerAvailable, verifier: ctx.routerIntentVerifier, deadlineMs: ctx.routerDeadlineMs, workerEnabled: ctx.workerEnabled,
    desktopEnabled: Boolean((ctx.desktopExecutor || ctx.workerEnabled) && ctx.desktopAutomationEnabled), threads: ctx.threadHooks,
  })

  function config() { return readSessionConfig(db) }

  function updateConfig(value: Partial<SessionConfig>) {
    const previous = config()
    const next = { ...previous, ...value }
    if (JSON.stringify(previous) === JSON.stringify(next)) return false
    saveSessionConfig(db, next)
    events.persistent({ type: 'config.updated', config: next })
    return true
  }

  function syncCatalog(
    providerVersion: string | null,
    offer: Pick<SessionConfig, 'model' | 'thoughtLevel' | 'modelConfig' | 'thoughtLevelConfig'>,
    observedAtMs = nowFn(),
  ) {
    if (observedAtMs < lastCatalogObservedAtMs) return
    lastCatalogObservedAtMs = observedAtMs
    const current = config()
    const nextVersion = providerVersion ?? current.providerVersion
    const modelConfig = activeModelConfig(offer.modelConfig)
    if (!modelConfig) {
      if (providerVersion && providerVersion !== current.providerVersion) {
        updateConfig({
          modelConfig: null,
          thoughtLevelConfig: null,
          providerVersion,
          ...(current.routingMode === 'auto' ? { model: null, thoughtLevel: null } : {}),
        })
        return
      }
      if (current.routingMode === 'pinned' && current.model && !current.thoughtLevelConfig && current.providerVersion === providerVersion) {
        const capability = readModelCapability(db, providerVersion, current.model)
        if (capability?.thoughtOptions) updateConfig({ thoughtLevelConfig: capability.thoughtOptions })
      }
      return
    }
    const allowedIds = new Set(modelConfig.options.map(({ value }) => value))
    const pruned = pruneModelCapabilities(db, nextVersion, allowedIds)
    const versionChanged = nextVersion !== current.providerVersion
    const menuChanged = JSON.stringify(current.modelConfig) !== JSON.stringify(modelConfig)
    const missingChoices = current.routingMode === 'auto' && !current.modelConfig
    const autoModelDropped = current.routingMode === 'auto' && Boolean(current.model && !allowedIds.has(current.model))
    const fallbackModel = allowedIds.has(modelConfig.currentValue) ? modelConfig.currentValue : null
    const nextModel = missingChoices
      ? current.model ?? ctx.defaultModel ?? fallbackModel
      : autoModelDropped
        ? fallbackModel
        : current.model
    const nextThoughtLevel = missingChoices
      ? current.thoughtLevel ?? (fallbackModel && offer.model === fallbackModel ? offer.thoughtLevel : null)
      : autoModelDropped
        ? (fallbackModel && offer.model === fallbackModel ? offer.thoughtLevel : null)
        : current.thoughtLevel
    let nextThoughtConfig = current.thoughtLevelConfig
    if (current.routingMode === 'auto') {
      if (versionChanged || menuChanged || !current.thoughtLevelConfig || autoModelDropped) {
        const targetModel = nextModel ?? fallbackModel
        nextThoughtConfig = targetModel && offer.model === targetModel
          ? offer.thoughtLevelConfig
          : targetModel ? readModelCapability(db, nextVersion, targetModel)?.thoughtOptions ?? null : null
      }
    } else if (current.model && allowedIds.has(current.model)) {
      if (versionChanged || !current.thoughtLevelConfig) {
        nextThoughtConfig = current.model === offer.model
          ? offer.thoughtLevelConfig
          : readModelCapability(db, nextVersion, current.model)?.thoughtOptions ?? null
      }
    } else if (current.model) {
      nextThoughtConfig = null
    }
    const changed = updateConfig({
      model: nextModel,
      thoughtLevel: nextThoughtLevel,
      modelConfig,
      thoughtLevelConfig: nextThoughtConfig,
      providerVersion: nextVersion,
    })
    if (pruned && !changed) onCapabilityChanged()
  }

  function seedMenus(providerVersion: string | null, initial: SessionOffer, observedAtMs?: number) {
    syncCatalog(providerVersion, initial, observedAtMs)
  }
  function onCapabilityChanged() {
    events.persistent({ type: 'config.updated', config: config() }, 2, 2)
  }
  const modelRouter = new AdaptiveModelRouter(db, ctx.deterministicRouting ? seededRandom(42) : Math.random)
  const workerAmbient = primaryAmbientContext(db, ctx.vault, ctx.memoryCredentials, nowFn, { excludeChat: true })
  const waits = createCommandWaits({ db, epoch, launch: ctx.launchWait, publish, timeline, shutdown })
  const worker = createPrimaryWorker({
    waits,
    ...ctx, ambient: workerAmbient, modelRouter, seedMenus, onCapabilityChanged,
    attemptDeadlines, attemptMonitors,
    workerWatchdogTimeoutMs: watchdogTimeoutMs,
    workerExtendedSilenceTimeoutMs: extendedSilenceTimeoutMs,
    workerStaleAfterTextGraceMs: staleAfterTextGraceMs,
    classifyStaleBackgroundReply: ctx.classifyStaleBackgroundReply,
    onStaleAutoDeliverReady: () => { if (!shutdown.aborted) checkWatchdog(nowFn()) },
    now: nowFn,
  })

  function finish(task: TurnV2, status: 'completed' | 'failed' | 'cancelled' | 'interrupted_unknown',
    drained: boolean, reply?: NonNullable<Parameters<typeof completeTask>[5]>, failureReason?: string, compactNotice?: string,
    takeoverWait?: PendingDesktopTakeover, fallbackDraft?: string) {
    if (shutdown.aborted) return
    const current = findTask(db, task.id)
    if (!current) return
    const unknownOperations = countUnknownOperations(db, task)
    if (!drained || (unknownOperations && status !== 'completed')) status = 'interrupted_unknown'
    const autoDeliverIntent = steering.isAutoDeliverIntent(task.id, task.generation)
    const completingAppend = !unknownOperations && current.executionStatus === 'cancelling' && drained && status === 'completed'
      && reply && canCompleteAppendedWorker(db, task, reply)
    const completingAutoDeliver = !completingAppend && !unknownOperations && current.executionStatus === 'cancelling' && drained && status === 'completed'
      && reply && canCompleteAutoDeliveredWorker(db, task, reply, autoDeliverIntent)
    if (completingAppend && reply) {
      const result = completeAppendedWorker(db, task, nowFn(), reply)
      if (result) {
        finishTurnStream(db, task, true, false)
        settled(result)
        return
      }
    }
    if (completingAutoDeliver && reply) {
      const result = completeAutoDeliveredWorker(db, task, nowFn(), reply, autoDeliverIntent)
      if (result) {
        finishTurnStream(db, task, true, false)
        settled(result)
        return
      }
    }
    const deliverStream = status === 'completed' && current.executionStatus !== 'cancelling'
    finishTurnStream(db, task, deliverStream, !deliverStream && !deliveryExternallyForgotten(db, task))
    if (current.executionStatus === 'cancelling') {
      if (fallbackDraft && !deliveryExternallyForgotten(db, task)) {
        saveTurnSteps(db, task, { steps: [], activeSeq: 0, truncatedCount: 0, lastDraft: { turnId: task.id, text: fallbackDraft } })
      }
      steering.finish(task, drained && status !== 'interrupted_unknown')
      return
    }
    const uncertainSummary = status === 'interrupted_unknown' || (status === 'completed' && unknownOperations)
      ? summarizeUnknownOperations(db, task)
      : undefined
    const reason = status === 'interrupted_unknown'
      ? formatUncertainReason(uncertainSummary!)
      : status === 'completed' && unknownOperations
        ? `有 ${unknownOperations} 项已发起的工具操作结果待核对${formatTargetSuffix(uncertainSummary!.labels)}。请先在操作目标处确认实际结果，再决定是否重做。`
        : status === 'failed' ? failureReason ?? (task.source !== 'router' && !ctx.workerEnabled ? 'Worker 执行器隔离能力尚未启用' : '任务未能完成') : null
    const eligibleTakeover = status === 'completed' && unknownOperations === 0 && takeoverWait && readTurnInput(db, task.id).allowDesktop
      ? takeoverWait
      : undefined
    const wait = !unknownOperations && !eligibleTakeover && current.executionStatus === 'running' ? waits.pending(task.id) : undefined
    const result = completeTask(db, task, status, nowFn(), reason, status === 'completed' ? reply : undefined, false, compactNotice, eligibleTakeover, wait)
    if (result) {
      settled({ ...result, successor: undefined })
      if (result.takeoverWaitCreated) {
        knownActiveWaits = ctx.desktop ? listActiveTakeoverWaits(db).length : 0
        ctx.desktop?.notifyWaitsChanged()
      }
    }
  }

  async function execute(task: TurnV2) {
    const controller = new AbortController()
    const signal = AbortSignal.any([shutdown, controller.signal])
    steering.track(task, controller)
    publish(task)
    const state: { drained: boolean; quiescence?: Promise<unknown> } = { drained: true }
    try {
      if (task.source === 'router') await router.execute(task, signal)
      else if (!ctx.workerEnabled && !(ctx.projectExecutor && findTaskThread(db, task.sessionId)) && !(task.source === 'worker' && ctx.desktopExecutor && ctx.desktopAutomationEnabled
        && readTurnInput(db, task.id).allowDesktop)) finish(task, 'failed', true)
      else {
        const { status, reply, failureReason, handback, compactNotice, takeoverWait, fallbackDraft } = await worker.execute(task, signal, state)
        if (ctx.sessionCache) await state.quiescence?.catch(() => undefined)
        if (handback && state.drained && !shutdown.aborted) {
          if (settleWorkerHandback(db, task, handback, epoch, {
            permissions: ctx.permissions, publish, wakeOutbox: ctx.wakeOutbox,
          })) return
          const fallbackStatus = hasUnknownOperation(db, task) ? 'interrupted_unknown' : 'failed'
          finish(task, fallbackStatus, state.drained, undefined, fallbackStatus === 'failed' ? '已产生外部交互，无法退回' : undefined)
          return
        }
        finish(task, status, state.drained, reply, failureReason, compactNotice, takeoverWait, fallbackDraft)
      }
    } catch (error) {
      if (task.source === 'router') {
        if (signal.aborted) { steering.finish(task, true); return }
        const checked = finishInterruptedRouterCheck(db, task, nowFn())
        if (checked) { settled({ ...checked, successor: undefined }); return }
      }
      if (ctx.sessionCache) await state.quiescence?.catch(() => undefined)
      const reason = error instanceof BrokerError ? friendlyFailureReason(error.code) : undefined
      finish(task, signal.aborted ? 'cancelled' : 'failed', state.drained, undefined, reason)
    } finally {
      finishTurnStream(db, task, false, !deliveryExternallyForgotten(db, task))
      waits.finished(task.id)
      steering.release(task)
      await state.quiescence?.catch(() => undefined)
      await ctx.sessionCache?.prune().catch(() => { process.stderr.write('Worker 会话库存清理失败\n') })
    }
  }

  const maintenance = ctx.sessionCache && createThreadAutoCompact({ ...ctx, nudgeMemory: memory?.nudge, modelRouter, cache: ctx.sessionCache,
    wake: () => scheduler.wake() })
  ctx.sessionCache?.registerMaintenance(async () => { await maintenance?.preemptAll() })
  const scheduler = createPrimaryScheduler({ maintenance, db, sessionId, epoch, shutdown, budget, desktop: ctx.desktop, execute, publishFollower: publish,
    reserveRouter: () => budget.reserveRouter(router.enabled ? sessionId : undefined, router.enabled ? 'coord' : 'micro'),
  })
  const { wake } = scheduler

  const supervisor = createSubsessionSupervisor({
    db,
    sessionId,
    epoch,
    events,
    shutdown,
    vault: ctx.vault,
    credentials: ctx.memoryCredentials,
    runRouterEvent: scheduler.deferRouterEvent,
    executeRouterEvent: router.executeSubsessionEvent,
    recordCatchup: (note) => router.recordCatchup(sessionId, note),
    onAdmittedAutoReply: ({ turn, message }) => {
      timeline(message)
      publish(turn)
    },
    onPrimaryMessage: timeline,
    onThreadPublished: (id) => ctx.threadHooks?.publish(id),
  })

  function checkWatchdog(now: number) {
    waits.check()
    const stoppedKeys = new Set<string>()
    for (const task of stalledTasks(db, sessionId, now, now - watchdogTimeoutMs, routerPreparationMs)) {
      const key = `${task.id}:${task.generation}`
      if (task.source !== 'router') {
        if (hasExpiredPermission(db, task.id, now)) {
          steering.stop(task.id, task.generation, undefined, '后台任务或审批超时', task.sessionId)
          stoppedKeys.add(key)
          continue
        }
        if (hasActivePendingPermission(db, task.id, now)) continue
        const monitor = attemptMonitors.get(key)
        const staleVerdict = monitor?.checkStaleAutoDeliver(now)
        if (staleVerdict === 'auto_deliver') {
          steering.stop(task.id, task.generation, undefined, '后台任务或审批超时', task.sessionId, 'stale_background_auto_deliver')
          stoppedKeys.add(key)
          continue
        }
        const extendedDeadline = monitor ? monitor.silenceDeadline() : attemptDeadlines.get(key)?.()
        if (extendedDeadline !== undefined && now < extendedDeadline) continue
      }
      steering.stop(task.id, task.generation, undefined, '后台任务或审批超时', task.sessionId)
      stoppedKeys.add(key)
    }
    // Also inspect all live in-memory worker attempts so hard per-tool ceilings and 3m stale-background
    // auto-delivery trigger even if heartbeat_at_ms was recently updated by text or other activity.
    for (const [key, monitor] of attemptMonitors) {
      if (stoppedKeys.has(key)) continue
      const current = findTask(db, monitor.task.id)
      if (!current || current.executionStatus !== 'running' || current.generation !== monitor.task.generation) continue
      if (hasExpiredPermission(db, current.id, now)) {
        steering.stop(current.id, current.generation, undefined, '后台任务或审批超时', current.sessionId)
        continue
      }
      if (hasActivePendingPermission(db, current.id, now) || monitor.hasPendingPermission()) continue
      const staleVerdict = monitor.checkStaleAutoDeliver(now)
      if (staleVerdict === 'auto_deliver') {
        steering.stop(current.id, current.generation, undefined, '后台任务或审批超时', current.sessionId, 'stale_background_auto_deliver')
        continue
      }
      const extendedDeadline = monitor.silenceDeadline()
      if (extendedDeadline !== undefined && now >= extendedDeadline) {
        steering.stop(current.id, current.generation, undefined, '后台任务或审批超时', current.sessionId)
      }
    }
    if (ctx.desktop) {
      const expired = ctx.desktop.reconcileWaits(now)
      if (expired > 0) {
        knownActiveWaits = listActiveTakeoverWaits(db).length
        ctx.desktop.notifyWaitsChanged()
      }
    }
    wake()
  }

  const stopWatchdog = createWatchdog({
    check: checkWatchdog,
    async sweep(now) {
      await Promise.all([ctx.attachments.sweep(now), ctx.sessionCache?.prune()])
    },
    onError: () => process.stderr.write('后台巡检失败\n'),
  })
  wake()
  supervisor.wake()

  return {
    waits,
    nudgeMemory: (id: string) => memory?.nudge(id),
    wakeMemory: () => memory?.wake(),
    async tickMemoryIdle() {
      await memory?.tickIdle()
    },
    async consolidateMemory() {
      if (!memory) {
        const diagnostic: ModelTierDiagnostic = { code: 'model_unavailable', detail: 'memory_coordinator_unconfigured' }
        observeFailureDiagnostic(ctx.failureObserver, { source: 'memory_consolidate', ...diagnostic, timestampMs: nowFn() })
        throw new WorkbenchError(503, '记忆整理模型不可用', diagnostic)
      }
      try {
        return await memory.consolidate()
      } catch (error) {
        if (error instanceof MemoryModelUnavailable) {
          const diagnostic: ModelTierDiagnostic = error.diagnostic ?? { code: 'unknown', detail: error.message }
          observeFailureDiagnostic(ctx.failureObserver, { source: 'memory_consolidate', ...diagnostic, timestampMs: nowFn() })
          throw new WorkbenchError(503, '记忆整理模型不可用', diagnostic)
        }
        throw error
      }
    },
    get routerEnabled() { return router.enabled },
    get memoryConsolidationEnabled() { return Boolean(memory) },
    wake,
    checkWatchdog(now = nowFn()) { checkWatchdog(now) },
    preemptMaintenance: async () => { await maintenance?.preemptAll() },
    get workerSlots() { return budget.maxPhysicalWorkerSlots },
    config,
    seedConfig(probe: SessionConfig, observedAtMs?: number) {
      syncCatalog(probe.providerVersion, probe, observedAtMs)
    },
    permissionChanged(permission: PermissionRequest) {
      const task = findTask(db, permission.turnId)
      if (!task || (task.sessionId !== sessionId && !isOwnedTaskThread(db, task.sessionId, sessionId)) || task.source === 'user') return
      if (permission.status === 'expired' && task.source === 'routine' && task.executionStatus === 'running') {
        steering.stop(task.id, task.generation, undefined, '后台审批超时')
      } else publish(task)
      try { supervisor.permissionChanged(permission) } catch { /* never break permission coordinator flow */ }
    },
    threadAdmitted({ turn, message, cancellation, waitsSuperseded }: {
      turn: TurnV2; message: MessageV2; cancellation?: Parameters<typeof steering.apply>[0]; waitsSuperseded?: boolean
    }) {
      memory?.wake()
      timeline(message)
      if (cancellation) steering.apply(cancellation)
      else {
        if (turn.executionStatus === 'cancelling') steering.revokeAutoDeliver(turn.id)
        publish(turn)
      }
      if (waitsSuperseded) {
        knownActiveWaits = ctx.desktop ? listActiveTakeoverWaits(db).length : 0
        ctx.desktop?.notifyWaitsChanged()
      }
    },
    resumeTakeoverWait(params: Omit<Parameters<typeof consumeTakeoverWaitAndEnqueue>[1], 'runEpoch' | 'now'>) {
      const result = consumeTakeoverWaitAndEnqueue(db, { ...params, runEpoch: epoch, now: nowFn() })
      if (!result.ok) {
        if (result.error === 'takeover_wait_expired' || result.error === 'takeover_window_lost') {
          knownActiveWaits = ctx.desktop ? listActiveTakeoverWaits(db).length : 0
          ctx.desktop?.notifyWaitsChanged()
        }
        return result
      }
      knownActiveWaits = ctx.desktop ? listActiveTakeoverWaits(db).length : 0
      publish(result.task)
      ctx.desktop?.notifyWaitsChanged()
      return { ok: true as const, turnId: result.task.id }
    },
    threadAnchor: timeline,
    publishRoutine({ turn, message }: { turn: TurnV2; message: MessageV2 }) {
      timeline(message)
      publish(turn)
    },
    deferHeartbeat: scheduler.deferHeartbeat,
    post(request: PrimaryMessageRequest, attachmentsEnabled: boolean) {
      shutdown.throwIfAborted()
      const desktopRequested = request.desktop === true || /^\/desktop(?:\s|$)/u.test(request.text ?? '')
      if (desktopRequested && !ctx.desktopAutomationEnabled && !isRouterControlCommand(request.text ?? '')) throw new WorkbenchError(409, '云电脑浏览器操作尚未启用')
      if (request.attachmentIds?.length && !attachmentsEnabled) throw new WorkbenchError(503, '执行器附件能力尚未启用')
      const result = admitPrimaryMessage(db, sessionId, request, {
        runEpoch: epoch, now: nowFn(), deterministic: desktopRequested || !router.enabled,
        desktop: desktopRequested, maxPromptBytes, desktopEnabled: ctx.desktopAutomationEnabled,
        canDispatch: ctx.workerEnabled || Boolean(ctx.desktopAutomationEnabled && ctx.desktopExecutor),
      })
      if (result.result === 'conflict') throw new WorkbenchError(409, 'localId 已用于不同的消息')
      if (result.result === 'invalid_reply_target') throw new WorkbenchError(409, 'invalid_reply_target')
      if (result.result === 'invalid_attachment') throw new WorkbenchError(409, '附件不可用或已经绑定')
      if (result.result === 'prompt_too_large') throw new WorkbenchError(413, '执行输入过大')
      if (result.result === 'created') {
        memory?.wake()
        timeline(result.message)
        if ('settlement' in result && result.settlement) {
          if (result.cancellation) steering.apply(result.cancellation)
          settled({ ...result.settlement, successor: undefined })
        } else {
          if ('receipt' in result && result.receipt) timeline(result.receipt)
          publish(result.turn)
          if ('worker' in result && result.worker) publish(result.worker)
        }
      }
      return { message: result.message, turn: result.turn }
    },
    respondCard(request: CardRespondRequest) {
      shutdown.throwIfAborted()
      return respondToCard({
        db,
        epoch,
        events,
        routerEnabled: () => router.enabled,
        workerEnabled: ctx.workerEnabled || Boolean(ctx.projectExecutor),
        desktopEnabled: ctx.desktopAutomationEnabled,
        canDispatch: ctx.workerEnabled || Boolean(ctx.desktopAutomationEnabled && ctx.desktopExecutor),
        now: nowFn,
        recordCatchup: (note) => router.recordCatchup(sessionId, note),
        onPrimaryAdmitted(result) {
          memory?.wake()
          timeline(result.message)
          if ('settlement' in result && result.settlement) {
            if (result.cancellation) steering.apply(result.cancellation)
            settled({ ...result.settlement, successor: undefined })
          } else {
            if ('receipt' in result && result.receipt) timeline(result.receipt)
            publish(result.turn)
            if ('worker' in result && result.worker) publish(result.worker)
          }
        },
        onThreadAdmitted(result) {
          memory?.wake()
          timeline(result.message)
          if ('cancellation' in result && result.cancellation) steering.apply(result.cancellation)
          else {
            if (result.turn.executionStatus === 'cancelling') steering.revokeAutoDeliver(result.turn.id)
            publish(result.turn)
          }
          if ('waitsSuperseded' in result && result.waitsSuperseded) {
            knownActiveWaits = ctx.desktop ? listActiveTakeoverWaits(db).length : 0
            ctx.desktop?.notifyWaitsChanged()
          }
        },
      }, request)
    },
    stop(turnId: string, generation: number, instruction?: string, owner = sessionId) {
      const task = steering.stop(turnId, generation, instruction, undefined, owner)
      if (!task) throw new WorkbenchError(409, '任务已结束或代次已变更')
      return task
    },
    async close() {
      stopTrackingViews()
      await maintenance?.close()
      await Promise.all([waits.close(), stopWatchdog(), memory?.close(), supervisor.close(), scheduler.close()])
    },
  }
}

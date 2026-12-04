import type { readCustomContext } from '../proactive/context-assembler.ts'
import { abandonFailedWorkerAttempt } from '../db/session-bindings.ts'
import type { BindingFence } from '../db/session-bindings.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import { prepareWorkerContinuation } from './worker-continuation.ts'
import { prepareWorkerAttempt } from './worker-attempt-environment.ts'
import { workerAttemptEvents } from './worker-attempt-events.ts'
import { workerUsageContext } from './worker-attempt-context.ts'
import type { TurnV2 } from '@hachimi/protocol'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import type { prepareProjectExecution } from '../acp/project-execution.ts'
import { findTaskThread, recordTaskThreadOutput, setTaskThreadStatusLabel } from '../db/task-threads.ts'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import type { NegotiatedConfig, SessionOffer } from '../acp/session-config.ts'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'
import type { openDatabase } from '../db/database.ts'
import type { ModelArm } from '../db/model-arm-stats.ts'
import { readTaskContext } from '../db/primary-read.ts'
import { findTask } from '../db/primary-tasks.ts'
import { hasOperation } from '../db/steering.ts'
import { AdaptiveModelRouter } from './adaptive-model-router.ts'
import { hydrogenToolSelector } from './broker-tool-budget.ts'
import { BrokerError } from './broker-http.ts'
import { resolveModelRoutingContext } from './model-routing-context.ts'
import { createWorkerModelRouting } from './worker-model-routing.ts'
import type { AttachmentStore } from './attachments.ts'
import type { HandbackPayload } from './broker-handback.ts'
import { mountWorkerTools } from './worker-tools.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { McpBroker, WorkerBrokerAccess } from './mcp-broker.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import type { PrimaryAmbient } from './primary-context.ts'
import { workerDelta, workerPrompt } from './worker-prompt.ts'
import { stripOpening } from './receipt-text.ts'
import { sealPartialWorkerReports, sealWorkerReports } from './report-sealing.ts'

export type WorkerContext = {
  ambient?: PrimaryAmbient
  sessionCache?: GatewaySessionCache
  db: ReturnType<typeof openDatabase>
  executor: AgentExecutor
  desktopExecutor?: AgentExecutor
  permissionLifetimeMs?: number
  routinePermissionLifetimeMs?: number
  broker?: McpBroker
  workerBrokerAccess?: (task: TurnV2) => WorkerBrokerAccess
  desktopAutomationEnabled: boolean
  desktop?: DesktopLease
  desktopBridge?: DesktopMcpBridge
  events: GatewayEvents
  permissions: PermissionCoordinator
  workspace: string
  attachments: AttachmentStore
  fake: boolean
  scopedReports?: boolean
  threadHooks?: TaskThreadHooks
  projectExecution?: Awaited<ReturnType<typeof prepareProjectExecution>>
  projectExecutor?: AgentExecutor
  memoryChannel?: ModelTierChannel
  routingChannel?: ModelTierChannel
  modelRouter: AdaptiveModelRouter
  seedMenus?: (version: NegotiatedConfig['providerVersion'], initial: SessionOffer) => void
}

const friendlyErrors: Readonly<Record<string, string>> = {
  invalid_project_directory: '项目工作目录不存在或超出授权范围，请重新选择有效目录。',
  project_execution_unavailable: '项目执行环境当前不可用，请检查项目配置后重试。',
  broker_upstream_failed: '外部应用调用失败，请检查参数或应用授权后重试。',
  broker_upstream_unavailable: '外部应用服务暂时不可用，请稍后重试。',
  desktop_mcp_upstream_unavailable: '云电脑浏览器服务暂不可用，请稍后重试。',
  vault_locked: '凭据保险库已锁定，请解锁后重试。',
  vault_unconfigured: '凭据保险库尚未配置，请先完成设置。',
  broker_grant_invalid: '应用连接授权已失效，请重新发起或重新授权连接。',
  broker_account_unavailable: '应用连接不可用或尚未授权，请检查连接状态。',
}

export function friendlyFailureReason(code: string) {
  return friendlyErrors[code] ?? code
}

type WorkerState = {
  quiescence?: Promise<unknown>
  drained: boolean
}

export function resolveRoutingChannel<T>(
  parentTurnId: TurnV2['parentTurnId'], parentStatus: TurnV2['executionStatus'] | undefined, routingChannel?: T,
) {
  return !parentTurnId || parentStatus === 'failed' ? routingChannel : undefined
}

export function createPrimaryWorker(ctx: WorkerContext) {
  const { db, workspace, attachments } = ctx

  async function executeAttempt(task: TurnV2, signal: AbortSignal, state: WorkerState, attemptNo: number, stream: { published?: string }, previous?: ModelArm, replaces?: BindingFence) {
    const environment = await prepareWorkerAttempt(ctx, task, signal, attemptNo, Boolean(replaces))
    if (environment.error) return { status: 'failed' as const, failureReason: friendlyFailureReason(environment.error) }
    const { input, reportScope, directory, browser, executor, thread, projectExecution, project, activeExecutor, cwd, syncDirectory, chainId, nativeScoped } = environment
    const usage = workerUsageContext(task, attemptNo)
    const requestedAccess = ctx.workerBrokerAccess?.(task) ?? ctx.broker?.connectorAccess() ?? []
    const workbench = ctx.broker?.workbenchDefinitions(task) ?? []
    const isolatedTools = project || ctx.scopedReports || browser || workbench.length || requestedAccess.length
    const recallEnabled = Boolean(isolatedTools && ctx.broker?.recallEnabled(task))
    const handbackEnabled = Boolean(ctx.broker?.handbackEnabled(task))
    const { chunks, opening, progress, handlers, suppressPreview, stop } = workerAttemptEvents(ctx, task, signal, stream, environment)
    let externalCall = false
    let retrySetup: BindingFence | undefined
    let pendingHandback: HandbackPayload | undefined
    let handbackTimer: ReturnType<typeof setTimeout> | undefined
    const handbackAbort = new AbortController()

    async function work() {
      let tools: ReturnType<typeof mountWorkerTools> | undefined
      let unwatch: (() => unknown) | undefined
      try {
        const context = readTaskContext(db, task)
        const baseMessage = context.steer ?? (context.originText || input.instruction)
        const selectionMessage = context.append ? [baseMessage, context.append].filter(Boolean).join('\n\n') : baseMessage
        const extras = [recallEnabled ? [ctx.broker?.recallDefinition].filter((item): item is NonNullable<typeof item> => Boolean(item)) : [], workbench, browser?.tools ?? []]
        const preferredTools = ctx.broker && requestedAccess.length
          ? await ctx.broker.pickTools(requestedAccess, extras, selectionMessage, signal,
            ctx.memoryChannel && hydrogenToolSelector(ctx.memoryChannel, { ...usage, role: 'micro', origin: 'broker_tool_select' }))
          : undefined
        tools = ctx.broker && mountWorkerTools(ctx.broker, task, progress, signal, {
          connectors: requestedAccess, desktop: browser, workbench, recall: recallEnabled, message: selectionMessage,
          preferredTools, onExternalCall() { externalCall = true },
          handback: handbackEnabled ? {
            hasExternalCall: () => externalCall,
            hasAccepted: () => Boolean(pendingHandback),
            onAccepted(value) {
              pendingHandback = value
              suppressPreview()
              handbackTimer = setTimeout(() => handbackAbort.abort(), 2000).unref()
            },
          } : undefined,
        })
        const seed = (capsule?: string, trusted?: Awaited<ReturnType<typeof readCustomContext>>, visibleMemory?: ReturnType<typeof readTaskContext>['memory']) => workerPrompt(db, workspace, attachments, task, input, chainId || project || nativeScoped || cwd === directory ? reportScope : undefined,
          tools?.workbench ?? false, tools?.browser ?? false, tools?.recall ?? false,
          project && projectExecution ? { ...projectExecution, cwd } : undefined, context, tools?.omittedTools, ctx.ambient, capsule, trusted, visibleMemory, tools?.handback ?? false, tools?.readPublicUrl ?? false)
        const blocks = chainId ? undefined : await seed()
        signal.throwIfAborted()
        const parentStatus = task.parentTurnId ? findTask(db, task.parentTurnId)?.executionStatus : undefined
        const semanticChannel = resolveRoutingChannel(task.parentTurnId, parentStatus, ctx.routingChannel)
        const routingContext = await resolveModelRoutingContext(semanticChannel, input.routing, {
          instruction: input.instruction, multimodal: input.attachmentIds.length > 0 || Boolean(context.replyTo?.imageIds.length) || Boolean(blocks?.some(({ type }) => type === 'image' || type === 'resource')),
          desktop: input.desktop, browserEnabled: Boolean(tools?.browser),
        }, { ...usage, role: 'micro', origin: 'routing_classify' }, signal)
        const routing = createWorkerModelRouting(db, ctx.modelRouter, task, input.routing, routingContext, attemptNo, previous)
        const resume = chainId && ctx.sessionCache && await prepareWorkerContinuation({
          db, cache: ctx.sessionCache, task, attempt: attemptNo, environment, routing, routingContext,
          mcpServers: tools?.servers ?? [], mcpSignature: tools?.signature, signal, workspace, replaces,
          revoke: () => { void tools?.revoke().catch(() => undefined) },
          delta: () => workerDelta(db, attachments, task, context, input, workspace, reportScope, task.inputWatermarkSeq, tools?.omittedTools,
            tools?.readPublicUrl ?? false, tools?.browser ?? false),
          seed, deltaText: selectionMessage,
        })
        unwatch = resume ? resume.unwatch : undefined
        const status = await activeExecutor.execute({
          usage,
          mcpServers: tools?.servers, onDisconnected() { return tools?.revoke() },
          continuation: resume ? resume.continuation : undefined,
          scopedReport: nativeScoped ? { cwd, reportScope } : undefined,
          freshProcess: Boolean(browser || requestedAccess.length),
          sessionId: task.sessionId, text: input.instruction, blocks, signal: AbortSignal.any([resume ? resume.signal : signal, handbackAbort.signal]), isolated: true, cwd, project: project || undefined,
          async routeModel(session) {
            ctx.seedMenus?.(session.providerVersion, session.initial)
            return routing.routeModel(session)
          },
          onNegotiated(value, initial) {
            routing.onNegotiated(value)
            ctx.seedMenus?.(value.providerVersion, initial)
          },
          onProviderError: routing.onProviderError,
          onIsolated(quiescence) {
            state.drained = false
            state.quiescence = quiescence
          },
          ...handlers(() => tools),
        }).catch((error: unknown) => {
          if (resume && !resume.outcome().drained) return 'interrupted_unknown' as const
          throw error
        })
        if (resume) {
          const result = resume.outcome()
          state.drained &&= result.drained
          if (!externalCall && !pendingHandback && status === 'failed') retrySetup = result.retrySetup
        }
        return { status: resume && !state.drained ? 'interrupted_unknown' as const : status, routing }
      } finally {
        clearTimeout(handbackTimer)
        unwatch?.()
        await tools?.revoke()
      }
    }

    try {
      const { status, routing } = await work()
      const handback = !signal.aborted ? pendingHandback : undefined
      const lastDirectory = project && findTaskThread(db, task.sessionId)?.cwd
      if (lastDirectory) syncDirectory(lastDirectory)
      const reply = status === 'completed' && !signal.aborted && !handback
        ? await sealWorkerReports(workspace, attachments, task, stripOpening(chunks.join(''), opening), reportScope, Boolean(project || chainId || nativeScoped)) : undefined
      if ((status === 'cancelled' || (status === 'interrupted_unknown' && signal.aborted && state.drained))
        && (chainId || project || nativeScoped || cwd === directory)) {
        await sealPartialWorkerReports(db, workspace, attachments, task, reportScope, !chainId && !project && !nativeScoped && cwd === directory)
      }
      const { limited, failureReason, execution } = routing.result()
      const retryArm = limited && status === 'failed' && input.routing.routingMode === 'auto'
        && !externalCall && !handback && state.drained ? execution : undefined
      const friendlyReason = failureReason ? friendlyFailureReason(failureReason) : undefined
      if (thread && !retryArm && !retrySetup) {
        const now = Date.now()
        const cleared = setTaskThreadStatusLabel(db, task.sessionId, null, now)
        const finalSummary = status === 'completed' && reply?.text.trim() ? reply.text
          : status === 'failed' ? (friendlyReason ?? '任务未能完成') : undefined
        const updatedOutput = finalSummary ? recordTaskThreadOutput(db, task.sessionId, now, finalSummary) : false
        if (cleared || updatedOutput) ctx.threadHooks?.publish(task.sessionId)
      }
      return { status, reply, failureReason: friendlyReason, retryArm, retrySetup, handback }
    } catch (error) {
      if (error instanceof BrokerError && !signal.aborted) {
        const friendlyReason = friendlyFailureReason(error.code)
        if (thread) {
          const now = Date.now()
          const cleared = setTaskThreadStatusLabel(db, task.sessionId, null, now)
          const updatedOutput = recordTaskThreadOutput(db, task.sessionId, now, friendlyReason)
          if (cleared || updatedOutput) ctx.threadHooks?.publish(task.sessionId)
        }
        return { status: 'failed' as const, failureReason: friendlyReason }
      }
      if (thread) {
        if (setTaskThreadStatusLabel(db, task.sessionId, null, Date.now())) ctx.threadHooks?.publish(task.sessionId)
      }
      throw error
    } finally {
      const cleanup = stop(state.drained ? undefined : state.quiescence).catch(() => {
        process.stderr.write('Worker 临时目录清理失败\n')
      })
      if (state.drained) await cleanup
      else state.quiescence = cleanup
    }
  }

  async function execute(task: TurnV2, signal: AbortSignal, state: WorkerState) {
    const cacheUser = await ctx.sessionCache?.begin(signal)
    const lifetime = cacheUser ? AbortSignal.any([signal, cacheUser.signal]) : signal
    const stream: { published?: string } = {}
    try {
      let first = await executeAttempt(task, lifetime, state, 1, stream)
      if (first.retrySetup && !lifetime.aborted && !hasOperation(db, task)) {
        first = await executeAttempt(task, lifetime, state, 1, stream, undefined, first.retrySetup)
      }
      if (!first.retryArm || lifetime.aborted || hasOperation(db, task)) return first
      abandonFailedWorkerAttempt(db, task)
      return await executeAttempt(task, lifetime, state, 2, stream, first.retryArm)
    } finally {
      if (!state.drained && state.quiescence) void state.quiescence.finally(() => cacheUser?.release()).catch(() => undefined)
      else cacheUser?.release()
    }
  }

  return { execute }
}

import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { projectTurnV1, replyPreviewLimit } from '@hachimi/protocol'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { EventCollapser } from '../acp/event-collapser.ts'
import type { ToolKind } from '../acp/session-updates.ts'
import type { NegotiatedConfig, SessionOffer } from '../acp/session-config.ts'
import type { openDatabase } from '../db/database.ts'
import type { ModelArm } from '../db/model-arm-stats.ts'
import { readRootOpening, readTurnInput, saveTaskUsage, taskActivity } from '../db/primary-tasks.ts'
import { hasOperation, recordOperation } from '../db/steering.ts'
import { AdaptiveModelRouter } from './adaptive-model-router.ts'
import { modelRoutingContext } from './model-routing-context.ts'
import { createWorkerModelRouting } from './worker-model-routing.ts'
import { routinePermissionLifetime } from './background-approval.ts'
import type { AttachmentStore } from './attachments.ts'
import { BrokerError } from './broker-http.ts'
import { browserTool } from './broker-desktop.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { McpBroker, WorkerBrokerAccess } from './mcp-broker.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import { workerPrompt } from './primary-context.ts'
import { stripOpening } from './receipt-text.ts'
import { sealWorkerReports } from './report-sealing.ts'
import { createTurnProgress } from './turn-progress.ts'
import { startWorkerTimelineProgress } from './worker-timeline-progress.ts'

type WorkerContext = {
  db: ReturnType<typeof openDatabase>
  executor: AgentExecutor
  desktopExecutor?: AgentExecutor
  permissionLifetimeMs?: number
  routinePermissionLifetimeMs?: number
  progressIntervalMs?: number
  timeline?: (message: MessageV2) => void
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
  modelRouter: AdaptiveModelRouter
  seedMenus?: (version: NegotiatedConfig['providerVersion'], initial: SessionOffer) => void
}

type WorkerState = {
  quiescence?: Promise<unknown>
  drained: boolean
}

const writeKinds = new Set<ToolKind>(['execute', 'edit', 'delete', 'move', 'other'])
const maxResultBytes = 1024 * 1024

function qualifiedTool(name: string) {
  return /^(?:mcp_)?(hachimi(?:_[1-9]\d*)?)(?:_[a-f0-9]{8})?[_./:]([a-z0-9_]+)$/u.exec(name)
}

function desktopTool(name: string, server: string) {
  const qualified = qualifiedTool(name)
  return qualified ? qualified[1] === server && browserTool.test(qualified[2] ?? '') : browserTool.test(name)
}

export function createPrimaryWorker(ctx: WorkerContext) {
  const { db, workspace, attachments, desktop } = ctx

  async function executeAttempt(task: TurnV2, signal: AbortSignal, state: WorkerState, attemptNo: number, previous?: ModelArm) {
    const input = readTurnInput(db, task.id)
    const reportScope = attemptNo === 1 ? task.id : randomUUID()
    const directory = join(workspace, 'reports', reportScope)
    const desktopBridge = task.source === 'worker' && input.allowDesktop && ctx.desktopAutomationEnabled ? ctx.desktopBridge : undefined
    const browserEnabled = Boolean(desktopBridge && desktop && ctx.broker)
    const executor = (input.allowDesktop && (input.desktop || (browserEnabled && !ctx.scopedReports))) ? ctx.desktopExecutor ?? ctx.executor : ctx.executor
    const cwd = executor === ctx.desktopExecutor && !ctx.fake ? workspace : directory
    const managementAllowed = task.source === 'worker' && !ctx.workerBrokerAccess && input.allowWorkbenchTools
    const requestedAccess = ctx.workerBrokerAccess?.(task) ?? ctx.broker?.connectorAccess()
    const isolatedTools = ctx.scopedReports || browserEnabled || managementAllowed || Boolean(requestedAccess?.length)
    const recallEnabled = isolatedTools && (ctx.broker?.recallEnabled(task) ?? false)
    const blocks = await workerPrompt(db, workspace, attachments, task, input, cwd === directory ? reportScope : undefined, managementAllowed, browserEnabled, recallEnabled)
    if (ctx.fake && (!ctx.scopedReports || executor !== ctx.executor)) await mkdir(directory, { recursive: true, mode: 0o750 })
    signal.throwIfAborted()
    const collapser = new EventCollapser()
    const progress = createTurnProgress(projectTurnV1(task), ctx.events, 2)
    const chunks: string[] = []
    let preview = ''
    let publishedPreview: string | undefined
    let previewTimer: ReturnType<typeof setTimeout> | undefined
    let resultBytes = 0
    let lastActivity = 0
    const reportedOperations = new Set<string>()
    const context = modelRoutingContext(input.routing, {
      instruction: input.instruction, multimodal: input.attachmentIds.length > 0 || blocks.some(({ type }) => type === 'image'),
      desktop: input.desktop, browserEnabled,
    })
    const routing = createWorkerModelRouting(db, ctx.modelRouter, task, input.routing, context, attemptNo, previous)
    const permissionLifetimeMs = task.source === 'routine'
      ? routinePermissionLifetime(ctx.routinePermissionLifetimeMs) : ctx.permissionLifetimeMs ?? 15 * 60_000

    function publishPreview() {
      previewTimer = undefined
      if (signal.aborted) return
      const text = stripOpening(preview, readRootOpening(db, task))
      if (text === publishedPreview) return
      publishedPreview = text
      ctx.events.replyPreview(task, text)
    }

    function previewChunk(chunk: string) {
      if (!chunk || preview.length >= replyPreviewLimit || signal.aborted) return
      preview = (preview + chunk).slice(0, replyPreviewLimit)
      if (publishedPreview === undefined) publishPreview()
      else previewTimer ??= setTimeout(publishPreview, 80).unref()
    }

    function operation(id: string, target: string | null, status: 'dispatched_unknown' | 'succeeded' | 'failed') {
      const receipt = recordOperation(db, task, id, target, status, Date.now())
      if (receipt) ctx.events.persistent({ type: 'receipt.updated', receipt })
      return Boolean(receipt)
    }

    function observeOperation(update: Parameters<Parameters<AgentExecutor['execute']>[0]['onUpdate']>[0]) {
      if (!('toolCallId' in update)) return
      const { toolCallId: id, status } = update
      if (!writeKinds.has(collapser.toolKind(update.sessionId, id))) return
      if (status === 'in_progress' || status === 'completed' || status === 'failed') {
        if (!reportedOperations.has(id)) {
          reportedOperations.add(id)
          operation(id, null, 'dispatched_unknown')
        }
        if (status === 'completed' || status === 'failed') operation(id, null, status === 'completed' ? 'succeeded' : status)
      }
    }

    const timeline = startWorkerTimelineProgress(db, task, signal,
      ctx.timeline ?? ((message) => ctx.events.persistent({ type: 'message.created', message })), ctx.progressIntervalMs)

    async function work() {
      let mount: ReturnType<McpBroker['mount']> | undefined
      let management: ReturnType<McpBroker['mountWorkbench']>
      let browser: ReturnType<McpBroker['mountDesktop']> | undefined
      let recall: ReturnType<McpBroker['mountRecall']>
      function revoke() {
        recall?.revoke()
        management?.revoke()
        mount?.revoke()
        return browser?.revoke()
      }
      try {
        if ((requestedAccess?.length ?? 0) + Number(managementAllowed) + Number(browserEnabled) + Number(recallEnabled) > 32) {
          throw new BrokerError(400, 'broker_invalid_accounts')
        }
        if (requestedAccess?.length) mount = ctx.broker?.mount(task, requestedAccess, progress, signal)
        const connectorServers = mount?.servers ?? []
        if (desktopBridge && desktop) {
          browser = ctx.broker?.mountDesktop(task, desktopBridge, desktop, progress, signal, connectorServers.length)
        }
        const mcpServers = [...connectorServers, ...(browser ? [browser.server] : [])]
        if (managementAllowed) management = ctx.broker?.mountWorkbench(task, progress, signal, mcpServers.length)
        if (management) mcpServers.push(management.server)
        if (recallEnabled) recall = ctx.broker?.mountRecall(task, progress, signal, mcpServers.length)
        if (recall) mcpServers.push(recall.server)
        return await executor.execute({
          mcpServers, onDisconnected() { void revoke() },
          sessionId: task.sessionId, text: input.instruction, blocks, signal, isolated: true, cwd,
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
          onDrainingUpdate(update) {
            collapser.consumeUpdate(update)
            observeOperation(update)
          },
          onUpdate(update) {
            const now = Date.now()
            if (now - lastActivity >= 1000) {
              lastActivity = now
              taskActivity(db, task, now)
            }
            if (update.type === 'usage_update') saveTaskUsage(db, task, update.usage)
            const event = collapser.consumeUpdate(update)
            observeOperation(update)
            if (event.type === 'text') {
              if (resultBytes < maxResultBytes) {
                const chunk = event.text.slice(0, maxResultBytes - resultBytes)
                chunks.push(chunk)
                previewChunk(chunk)
                resultBytes += Buffer.byteLength(event.text)
              }
            } else {
              progress.observe(event.label)
              if (event.summary) timeline.observe(event.summary)
            }
          },
          onPermission(request, requestSignal) {
            const permissionSignal = AbortSignal.any([signal, requestSignal])
            if (permissionSignal.aborted) return Promise.resolve({ outcome: 'cancelled' })
            const { toolCallId, name, title } = request.toolCall
            const identity = collapser.toolIdentity(request.sessionId, toolCallId)
            const tool = name ?? identity?.name ?? title ?? identity?.title
            const qualified = tool && qualifiedTool(tool)
            const brokerGoverned = Boolean(qualified && (
              (recall && qualified[1] === recall.server.name && qualified[2] === 'recall_context')
              || (management && qualified[1] === management.server.name)
              || connectorServers.some((server, index) => server.name === qualified[1]
                && Boolean(requestedAccess?.[index]?.grantedTools.includes(qualified[2] ?? '')))
            ))
            if ((browser && tool && desktopTool(tool, browser.server.name)) || brokerGoverned) {
              const allow = request.options.find(({ kind }) => kind === 'allow_once')
              if (allow?.optionId && request.options.filter(({ optionId }) => optionId === allow.optionId).length === 1) {
                return Promise.resolve({ outcome: 'selected', optionId: allow.optionId })
              }
            }
            const { kind: actualKind, presentation: permission } = collapser.classifyPermission(request)
            if (actualKind === 'read' || actualKind === 'search') {
              const allow = permission.options.find(({ kind }) => kind === 'allow_once')
              if (allow) return Promise.resolve({ outcome: 'selected', optionId: allow.optionId })
            }
            const beforeAllow = writeKinds.has(actualKind) ? () => {
              reportedOperations.add(toolCallId)
              return operation(toolCallId, permission.targetSummary, 'dispatched_unknown')
            } : undefined
            return ctx.permissions.request(projectTurnV1(task), toolCallId, permission,
              permissionSignal, progress, { lifetimeMs: permissionLifetimeMs, beforeAllow })
          },
        })
      } finally {
        timeline.stop()
        await revoke()
      }
    }

    try {
      const status = await work()
      const reply = status === 'completed' && !signal.aborted
        ? await sealWorkerReports(workspace, attachments, task, stripOpening(chunks.join(''), readRootOpening(db, task)), reportScope) : undefined
      const { limited, failureReason, execution } = routing.result()
      return { status, reply, failureReason, retryArm: limited && status === 'failed' && input.routing.routingMode === 'auto'
        && !browserEnabled && !managementAllowed && !requestedAccess?.length && state.drained ? execution : undefined }
    } finally {
      clearTimeout(previewTimer)
      progress.stop()
    }
  }

  async function execute(task: TurnV2, signal: AbortSignal, state: WorkerState) {
    const first = await executeAttempt(task, signal, state, 1)
    if (!first.retryArm || signal.aborted || hasOperation(db, task)) return first
    ctx.events.replyPreview(task, '')
    return executeAttempt(task, signal, state, 2, first.retryArm)
  }

  return { execute }
}

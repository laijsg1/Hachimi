import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { projectTurnV1, replyPreviewLimit } from '@hachimi/protocol'
import type { MessageV2, TurnV2, SessionConfig } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { EventCollapser } from '../acp/event-collapser.ts'
import type { ToolKind } from '../acp/session-updates.ts'
import type { NegotiatedConfig } from '../acp/session-config.ts'
import type { openDatabase } from '../db/database.ts'
import { readOpening, readTurnInput, recordTaskConfig, saveTaskUsage, taskActivity } from '../db/primary-tasks.ts'
import { recordOperation } from '../db/steering.ts'
import { routinePermissionLifetime } from './background-approval.ts'
import type { AttachmentStore } from './attachments.ts'
import type { AgentLease, DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { McpBroker, WorkerBrokerAccess } from './mcp-broker.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import { workerPrompt } from './primary-context.ts'
import { stripOpening } from './receipt-text.ts'
import { sealWorkerReports } from './report-sealing.ts'
import { createTurnProgress } from './turn-progress.ts'
import { isWorkbenchManagementRequest } from './workbench-tools.ts'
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
  desktop?: DesktopLease
  desktopBridge?: DesktopMcpBridge
  events: GatewayEvents
  permissions: PermissionCoordinator
  workspace: string
  attachments: AttachmentStore
  fake: boolean
  scopedReports?: boolean
  config: () => SessionConfig
  negotiated: (config: NegotiatedConfig) => void
}

type WorkerState = {
  quiescence?: Promise<unknown>
  drained: boolean
}

const writeKinds = new Set<ToolKind>(['execute', 'edit', 'delete', 'move', 'other'])
const maxResultBytes = 1024 * 1024
const browserTool = /^browser_[a-z0-9_]+$/u

function desktopTool(name: string, server: string) {
  const qualified = /^(?:mcp_)?(hachimi(?:_[1-9]\d*)?)(?:_[a-f0-9]{8})?[_./:](browser_[a-z0-9_]+)$/u.exec(name)
  return qualified ? qualified[1] === server : browserTool.test(name)
}

export function createPrimaryWorker(ctx: WorkerContext) {
  const { db, workspace, attachments, desktop } = ctx

  async function execute(task: TurnV2, signal: AbortSignal, state: WorkerState) {
    const input = readTurnInput(db, task.id)
    const directory = join(workspace, 'reports', task.id)
    const executor = input.desktop ? ctx.desktopExecutor ?? ctx.executor : ctx.executor
    const cwd = executor === ctx.desktopExecutor && !ctx.fake ? workspace : directory
    const managementAllowed = task.source === 'worker' && !ctx.workerBrokerAccess && isWorkbenchManagementRequest(input.instruction)
    const blocks = await workerPrompt(db, workspace, attachments, task, input, cwd === directory, managementAllowed)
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
    const requested = ctx.config()
    const { model, thoughtLevel } = requested
    const permissionLifetimeMs = task.source === 'routine'
      ? routinePermissionLifetime(ctx.routinePermissionLifetimeMs) : ctx.permissionLifetimeMs ?? 15 * 60_000

    function publishPreview() {
      previewTimer = undefined
      if (signal.aborted) return
      const text = stripOpening(preview, readOpening(db, task, true))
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

    async function work(owner?: AgentLease) {
      const requestedAccess = ctx.workerBrokerAccess?.(task) ?? ctx.broker?.connectorAccess()
      const mount = requestedAccess?.length ? ctx.broker?.mount(task, requestedAccess, progress, signal) : undefined
      let management: ReturnType<McpBroker['mountWorkbench']>
      let browser: ReturnType<McpBroker['mountDesktop']> | undefined
      try {
        if (managementAllowed) management = ctx.broker?.mountWorkbench(task, progress, signal)
        const connectorServers = mount?.servers ?? []
        if (owner && ctx.desktopBridge && desktop) {
          browser = ctx.broker?.mountDesktop(task, ctx.desktopBridge, () => desktop.ownsAgent(owner), progress, signal, connectorServers.length)
        }
        const mcpServers = [...(management ? [management.server] : []), ...connectorServers, ...(browser ? [browser.server] : [])]
        return await executor.execute({
          mcpServers, onDisconnected() { management?.revoke(); mount?.revoke(); void browser?.revoke() },
          sessionId: task.sessionId, text: input.instruction, blocks, signal, isolated: true, cwd,
          config: { model: model ?? undefined, thoughtLevel: thoughtLevel ?? undefined },
          onNegotiated(value) {
            recordTaskConfig(db, task, { ...requested, ...value })
            ctx.negotiated(value)
          },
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
            } else progress.observe(event.label)
          },
          onPermission(request, requestSignal) {
            const permissionSignal = AbortSignal.any([signal, requestSignal])
            if (permissionSignal.aborted) return Promise.resolve({ outcome: 'cancelled' })
            const { toolCallId, name, title } = request.toolCall
            const identity = collapser.toolIdentity(request.sessionId, toolCallId)
            const tool = name ?? identity?.name ?? title ?? identity?.title
            if (input.desktop && owner && desktop?.ownsAgent(owner) && browser && tool && desktopTool(tool, browser.server.name)) {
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
        management?.revoke()
        mount?.revoke()
        await browser?.revoke()
      }
    }

    const stopTimelineProgress = startWorkerTimelineProgress(db, task, signal,
      ctx.timeline ?? ((message) => ctx.events.persistent({ type: 'message.created', message })), ctx.progressIntervalMs)
    try {
      let status: Awaited<ReturnType<typeof work>>
      if (input.desktop && desktop) {
        const outcome = Promise.withResolvers<Awaited<ReturnType<typeof work>>>()
        const owner = { turnId: task.id, generation: task.generation }
        const lease = desktop.runAgent(signal, async () => {
          try {
            outcome.resolve(await work(owner))
          } catch (error) {
            outcome.reject(error)
          } finally {
            await state.quiescence
          }
        }, owner)
        void lease.catch(outcome.reject)
        try { status = await outcome.promise }
        finally { state.quiescence = lease }
      } else status = await work()
      const reply = status === 'completed' && !signal.aborted
        ? await sealWorkerReports(workspace, attachments, task, stripOpening(chunks.join(''), readOpening(db, task, true))) : undefined
      return { status, reply }
    } finally {
      stopTimelineProgress()
      clearTimeout(previewTimer)
      progress.stop()
    }
  }

  return { execute }
}

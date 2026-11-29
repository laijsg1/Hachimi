import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { projectTurnV1, replyPreviewLimit } from '@hachimi/protocol'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import type { prepareProjectExecution } from '../acp/project-execution.ts'
import { findTaskThread, recordTaskThreadOutput, setTaskThreadDirectory } from '../db/task-threads.ts'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { containsPath } from '../acp/project-directories.ts'
import { EventCollapser, fallbackPermissionOptions } from '../acp/event-collapser.ts'
import type { ToolPermission } from '../acp/event-collapser.ts'
import { isRecord } from '../acp/session-updates.ts'
import type { ToolKind } from '../acp/session-updates.ts'
import type { NegotiatedConfig, SessionOffer } from '../acp/session-config.ts'
import type { openDatabase } from '../db/database.ts'
import type { ModelArm } from '../db/model-arm-stats.ts'
import { readTaskContext } from '../db/primary-read.ts'
import { readRootOpening, readTurnInput, saveTaskUsage, taskActivity } from '../db/primary-tasks.ts'
import { hasOperation, recordOperation } from '../db/steering.ts'
import { AdaptiveModelRouter } from './adaptive-model-router.ts'
import { modelRoutingContext } from './model-routing-context.ts'
import { createWorkerModelRouting } from './worker-model-routing.ts'
import { routinePermissionLifetime } from './background-approval.ts'
import type { AttachmentStore } from './attachments.ts'
import { desktopManifest, mountWorkerTools } from './worker-tools.ts'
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
  threadHooks?: TaskThreadHooks
  projectExecution?: Awaited<ReturnType<typeof prepareProjectExecution>>
  projectExecutor?: AgentExecutor
  modelRouter: AdaptiveModelRouter
  seedMenus?: (version: NegotiatedConfig['providerVersion'], initial: SessionOffer) => void
}

type WorkerState = {
  quiescence?: Promise<unknown>
  drained: boolean
}

const writeKinds = new Set<ToolKind>(['execute', 'edit', 'delete', 'move', 'other'])
const maxResultBytes = 1024 * 1024

function isReportEdit(toolCall: ToolPermission['toolCall'], cwd: string, directory: string) {
  const { rawInput, locations } = toolCall
  const paths = Array.isArray(locations) ? locations.map((location) => isRecord(location) ? location.path : undefined) : []
  if (isRecord(rawInput)) paths.push(...['TargetFile', 'FilePath', 'Path', 'path'].filter((key) => key in rawInput).map((key) => rawInput[key]))
  try {
    const parent = dirname(directory)
    const root = join(realpathSync(parent), basename(directory))
    if (realpathSync(directory) !== root) return false
    return paths.length > 0 && paths.every((value) => {
      if (typeof value !== 'string' || !value) return false
      let path = resolve(cwd, value)
      if (path === directory || !containsPath(directory, path)) return false
      while (!lstatSync(path, { throwIfNoEntry: false })) path = dirname(path)
      return containsPath(root, realpathSync(path))
    })
  } catch { return false }
}

export function createPrimaryWorker(ctx: WorkerContext) {
  const { db, workspace, attachments, desktop } = ctx

  async function executeAttempt(task: TurnV2, signal: AbortSignal, state: WorkerState, attemptNo: number, previous?: ModelArm) {
    const input = readTurnInput(db, task.id)
    const reportScope = attemptNo === 1 ? task.id : randomUUID()
    const directory = join(workspace, 'reports', reportScope)
    const desktopBridge = task.source === 'worker' && ctx.desktopAutomationEnabled ? ctx.desktopBridge : undefined
    const browser = desktopBridge && desktop && ctx.broker
      ? await desktopManifest(desktopBridge, desktop, signal, input.desktop) : undefined
    const executor = input.desktop || (browser && !ctx.scopedReports) ? ctx.desktopExecutor ?? ctx.executor : ctx.executor
    const thread = findTaskThread(db, task.sessionId)
    const projectExecution = thread && ctx.projectExecutor && ctx.projectExecution
    if (thread?.cwd && !projectExecution) return { status: 'failed' as const, failureReason: 'project_execution_unavailable' }
    let project = projectExecution && { cwd: thread.cwd ?? projectExecution.defaultCwd, reportScope }
    if (project && projectExecution) {
      try { project = { ...project, ...projectExecution.directory(project.cwd) } }
      catch { return { status: 'failed' as const, failureReason: 'invalid_project_directory' } }
    }
    const activeExecutor = project ? ctx.projectExecutor! : executor
    const cwd = project ? project.cwd : executor === ctx.desktopExecutor && !ctx.fake ? workspace : directory

    function syncDirectory(path: string) {
      if (!project || !projectExecution) return
      try {
        const work = projectExecution.repository(isAbsolute(path) ? path : resolve(project.cwd, path))
        if (work && setTaskThreadDirectory(db, task.sessionId, work.cwd, work.branchLabel, Date.now())) ctx.threadHooks?.publish(task.sessionId)
      } catch {}
    }
    if (project) syncDirectory(project.cwd)
    const requestedAccess = ctx.workerBrokerAccess?.(task) ?? ctx.broker?.connectorAccess() ?? []
    const workbench = ctx.broker?.workbenchDefinitions(task) ?? []
    const isolatedTools = project || ctx.scopedReports || browser || workbench.length || requestedAccess.length
    const recallEnabled = Boolean(isolatedTools && ctx.broker?.recallEnabled(task))
    if (!project && cwd === directory && (!ctx.scopedReports || executor !== ctx.executor)) await mkdir(directory, { recursive: true, mode: 0o750 })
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
    let externalCall = false
    const permissionLifetimeMs = task.source === 'routine'
      ? routinePermissionLifetime(ctx.routinePermissionLifetimeMs) : ctx.permissionLifetimeMs ?? 15 * 60_000

    function publishPreview() {
      previewTimer = undefined
      if (signal.aborted) return
      const text = stripOpening(preview, readRootOpening(db, task))
      if (text === publishedPreview) return
      publishedPreview = text
      ctx.events.replyPreview(task, text)
      if (thread && recordTaskThreadOutput(db, task.sessionId, Date.now(), text)) ctx.threadHooks?.publish(task.sessionId)
    }

    function previewChunk(chunk: string) {
      if (!chunk || preview.length >= replyPreviewLimit || signal.aborted) return
      preview = (preview + chunk).slice(0, replyPreviewLimit)
      if (publishedPreview === undefined) publishPreview()
      else previewTimer ??= setTimeout(publishPreview, 80).unref()
    }

    function operation(id: string, target: string | null, status: 'dispatched_unknown' | 'succeeded' | 'failed') {
      const receipt = recordOperation(db, task, id, target, status, Date.now())
      if (receipt) ctx.events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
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
      let tools: ReturnType<typeof mountWorkerTools> | undefined
      try {
        const context = readTaskContext(db, task)
        tools = ctx.broker && mountWorkerTools(ctx.broker, task, progress, signal, {
          connectors: requestedAccess, desktop: browser, workbench, recall: recallEnabled, message: context.steer ?? (context.originText || input.instruction),
          onExternalCall() { externalCall = true },
        })
        const blocks = await workerPrompt(db, workspace, attachments, task, input, project || cwd === directory ? reportScope : undefined,
          tools?.workbench ?? false, tools?.browser ?? false, tools?.recall ?? false, project && projectExecution ? { ...projectExecution, cwd } : undefined, context)
        signal.throwIfAborted()
        const routingContext = modelRoutingContext(input.routing, {
          instruction: input.instruction, multimodal: input.attachmentIds.length > 0 || blocks.some(({ type }) => type === 'image'),
          desktop: input.desktop, browserEnabled: false,
        })
        const routing = createWorkerModelRouting(db, ctx.modelRouter, task, input.routing, routingContext, attemptNo, previous)
        const status = await activeExecutor.execute({
          mcpServers: tools?.servers, onDisconnected() { void tools?.revoke() },
          freshProcess: Boolean(browser || requestedAccess.length),
          sessionId: task.sessionId, text: input.instruction, blocks, signal, isolated: true, cwd, project: project || undefined,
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
              if (thread && recordTaskThreadOutput(db, task.sessionId, now)) ctx.threadHooks?.publish(task.sessionId)
            }
            if (update.type === 'usage_update') saveTaskUsage(db, task, update.usage)
            const event = collapser.consumeUpdate(update)
            if (project && 'toolCallId' in update && update.status === 'completed') {
              const directory = collapser.toolIdentity(update.sessionId, update.toolCallId)?.workPath
              syncDirectory(directory ?? findTaskThread(db, task.sessionId)?.cwd ?? project.cwd)
            }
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
            if (tool && tools?.governs(tool)) {
              const options = request.options?.length ? request.options : fallbackPermissionOptions
              const allow = options.find(({ kind }) => kind === 'allow_once')
              if (allow?.optionId && options.filter(({ optionId }) => optionId === allow.optionId).length === 1) {
                return Promise.resolve({ outcome: 'selected', optionId: allow.optionId })
              }
            }
            const { kind: actualKind, presentation: permission } = collapser.classifyPermission(request)
            if (actualKind === 'read' || actualKind === 'search' || (task.source === 'worker' && (actualKind === 'fetch'
              || (actualKind === 'edit' && isReportEdit(request.toolCall, cwd, directory))))
              || (project && tool && ['read_file', 'list_dir', 'grep_search', 'find_by_name', 'write_file', 'edit_file', 'run_command'].includes(tool))) {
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
        return { status, routing }
      } finally {
        timeline.stop()
        await tools?.revoke()
      }
    }

    try {
      const { status, routing } = await work()
      const lastDirectory = project && findTaskThread(db, task.sessionId)?.cwd
      if (lastDirectory) syncDirectory(lastDirectory)
      const reply = status === 'completed' && !signal.aborted
        ? await sealWorkerReports(workspace, attachments, task, stripOpening(chunks.join(''), readRootOpening(db, task)), reportScope, Boolean(project)) : undefined
      const { limited, failureReason, execution } = routing.result()
      return { status, reply, failureReason, retryArm: limited && status === 'failed' && input.routing.routingMode === 'auto'
        && !externalCall && state.drained ? execution : undefined }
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

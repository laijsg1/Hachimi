import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { projectTurnV1, replyPreviewLimit } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import type { TaskThreadHooks } from './task-thread-orchestrator.ts'
import type { prepareProjectExecution } from '../acp/project-execution.ts'
import { findTaskThread, recordTaskThreadOutput, setTaskThreadDirectory, setTaskThreadStatusLabel } from '../db/task-threads.ts'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { containsPath } from '../acp/project-directories.ts'
import { EventCollapser, fallbackPermissionOptions } from '../acp/event-collapser.ts'
import type { ToolPermission } from '../acp/event-collapser.ts'
import { isRecord } from '../acp/session-updates.ts'
import type { ToolKind } from '../acp/session-updates.ts'
import type { NegotiatedConfig, SessionOffer } from '../acp/session-config.ts'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'
import type { openDatabase } from '../db/database.ts'
import type { ModelArm } from '../db/model-arm-stats.ts'
import { readTaskContext } from '../db/primary-read.ts'
import { findTask, readRootOpening, readTurnInput, saveTaskUsage, taskActivity } from '../db/primary-tasks.ts'
import { hasOperation, recordOperation } from '../db/steering.ts'
import { AdaptiveModelRouter } from './adaptive-model-router.ts'
import { hydrogenToolSelector } from './broker-tool-budget.ts'
import { BrokerError } from './broker-http.ts'
import { resolveModelRoutingContext } from './model-routing-context.ts'
import { createWorkerModelRouting } from './worker-model-routing.ts'
import { routinePermissionLifetime } from './background-approval.ts'
import type { AttachmentStore } from './attachments.ts'
import { desktopManifest, mountWorkerTools } from './worker-tools.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { McpBroker, WorkerBrokerAccess } from './mcp-broker.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'
import type { PrimaryAmbient } from './primary-context.ts'
import { workerPrompt } from './primary-context.ts'
import { stripOpening } from './receipt-text.ts'
import { sealWorkerReports } from './report-sealing.ts'
import { createTurnProgress } from './turn-progress.ts'

type WorkerContext = {
  ambient?: PrimaryAmbient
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

export function resolveRoutingChannel<T>(
  parentTurnId: TurnV2['parentTurnId'], parentStatus: TurnV2['executionStatus'] | undefined, routingChannel?: T,
) {
  return !parentTurnId || parentStatus === 'failed' ? routingChannel : undefined
}

export function createPrimaryWorker(ctx: WorkerContext) {
  const { db, workspace, attachments, desktop } = ctx

  async function executeAttempt(task: TurnV2, signal: AbortSignal, state: WorkerState, attemptNo: number, stream: { published?: string }, previous?: ModelArm) {
    const input = readTurnInput(db, task.id)
    const reportScope = attemptNo === 1 ? task.id : randomUUID()
    const directory = join(workspace, 'reports', reportScope)
    const desktopBridge = task.source === 'worker' && ctx.desktopAutomationEnabled ? ctx.desktopBridge : undefined
    const browser = desktopBridge && desktop && ctx.broker
      ? await desktopManifest(desktopBridge, desktop, signal, input.desktop) : undefined
    const executor = input.desktop || (browser && !ctx.scopedReports) ? ctx.desktopExecutor ?? ctx.executor : ctx.executor
    const thread = findTaskThread(db, task.sessionId)
    const projectExecution = thread && ctx.projectExecutor && ctx.projectExecution
    if (thread?.cwd && !projectExecution) return { status: 'failed' as const, failureReason: friendlyFailureReason('project_execution_unavailable') }
    let project = projectExecution && { cwd: thread.cwd ?? projectExecution.defaultCwd, reportScope }
    if (project && projectExecution) {
      try {
        project = { cwd: projectExecution.directory(project.cwd).cwd, reportScope }
      } catch {
        const candidates = [projectExecution.defaultCwd, projectExecution.workspace]
          .filter((dir, index, all) => dir !== project!.cwd && all.indexOf(dir) === index)
        let recovered: { cwd: string; reportScope: string } | undefined
        for (const candidate of candidates) {
          try {
            const resolved = projectExecution.directory(candidate)
            recovered = { cwd: resolved.cwd, reportScope }
            if (setTaskThreadDirectory(db, task.sessionId, resolved.cwd, resolved.branchLabel, Date.now())) {
              ctx.threadHooks?.publish(task.sessionId)
            }
            break
          } catch {}
        }
        if (!recovered) return { status: 'failed' as const, failureReason: friendlyFailureReason('invalid_project_directory') }
        project = recovered
      }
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
    const opening = readRootOpening(db, task)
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
      if (opening?.startsWith(preview.trimStart())) return
      const text = stripOpening(preview, opening)
      // A fresh attempt can continue an existing prefix. Otherwise keep it visible until the final reply arrives.
      if (!text.trim() || text === stream.published || (stream.published && !text.startsWith(stream.published))) return
      stream.published = text
      ctx.events.replyPreview(task, text)
      if (thread && recordTaskThreadOutput(db, task.sessionId, Date.now(), text)) ctx.threadHooks?.publish(task.sessionId)
    }

    function previewChunk(chunk: string) {
      if (!chunk || preview.length >= replyPreviewLimit || signal.aborted) return
      preview = (preview + chunk).slice(0, replyPreviewLimit)
      if (stream.published === undefined) publishPreview()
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

    async function work() {
      let tools: ReturnType<typeof mountWorkerTools> | undefined
      try {
        const context = readTaskContext(db, task)
        const selectionMessage = context.steer ?? (context.originText || input.instruction)
        const extras = [recallEnabled ? [ctx.broker?.recallDefinition].filter((item): item is NonNullable<typeof item> => Boolean(item)) : [], workbench, browser?.tools ?? []]
        const preferredTools = ctx.broker && requestedAccess.length
          ? await ctx.broker.pickTools(requestedAccess, extras, selectionMessage, signal,
            ctx.memoryChannel && hydrogenToolSelector(ctx.memoryChannel))
          : undefined
        tools = ctx.broker && mountWorkerTools(ctx.broker, task, progress, signal, {
          connectors: requestedAccess, desktop: browser, workbench, recall: recallEnabled, message: selectionMessage,
          preferredTools, onExternalCall() { externalCall = true },
        })
        const blocks = await workerPrompt(db, workspace, attachments, task, input, project || cwd === directory ? reportScope : undefined,
          tools?.workbench ?? false, tools?.browser ?? false, tools?.recall ?? false,
          project && projectExecution ? { ...projectExecution, cwd } : undefined, context, tools?.omittedTools, ctx.ambient)
        signal.throwIfAborted()
        const parentStatus = task.parentTurnId ? findTask(db, task.parentTurnId)?.executionStatus : undefined
        const semanticChannel = resolveRoutingChannel(task.parentTurnId, parentStatus, ctx.routingChannel)
        const routingContext = await resolveModelRoutingContext(semanticChannel, input.routing, {
          instruction: input.instruction, multimodal: input.attachmentIds.length > 0 || blocks.some(({ type }) => type === 'image'),
          desktop: input.desktop, browserEnabled: Boolean(tools?.browser),
        }, signal)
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
              progress.observe(event.summary ?? event.label)
              if (event.summary) {
                if (thread && setTaskThreadStatusLabel(db, task.sessionId, event.summary, now)) {
                  ctx.threadHooks?.publish(task.sessionId)
                }
              }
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
            const trustedSource = task.source === 'worker' || task.source === 'routine'
            if (actualKind === 'read' || actualKind === 'search' || (trustedSource && (actualKind === 'fetch'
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
        await tools?.revoke()
      }
    }

    try {
      const { status, routing } = await work()
      const lastDirectory = project && findTaskThread(db, task.sessionId)?.cwd
      if (lastDirectory) syncDirectory(lastDirectory)
      const reply = status === 'completed' && !signal.aborted
        ? await sealWorkerReports(workspace, attachments, task, stripOpening(chunks.join(''), opening), reportScope, Boolean(project)) : undefined
      const { limited, failureReason, execution } = routing.result()
      const retryArm = limited && status === 'failed' && input.routing.routingMode === 'auto'
        && !externalCall && state.drained ? execution : undefined
      const friendlyReason = failureReason ? friendlyFailureReason(failureReason) : undefined
      if (thread && !retryArm) {
        const now = Date.now()
        const cleared = setTaskThreadStatusLabel(db, task.sessionId, null, now)
        const finalSummary = status === 'completed' && reply?.text.trim() ? reply.text
          : status === 'failed' ? (friendlyReason ?? '任务未能完成') : undefined
        const updatedOutput = finalSummary ? recordTaskThreadOutput(db, task.sessionId, now, finalSummary) : false
        if (cleared || updatedOutput) ctx.threadHooks?.publish(task.sessionId)
      }
      return { status, reply, failureReason: friendlyReason, retryArm }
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
      clearTimeout(previewTimer)
      progress.stop()
    }
  }

  async function execute(task: TurnV2, signal: AbortSignal, state: WorkerState) {
    const stream: { published?: string } = {}
    const first = await executeAttempt(task, signal, state, 1, stream)
    if (!first.retryArm || signal.aborted || hasOperation(db, task)) return first
    return executeAttempt(task, signal, state, 2, stream, first.retryArm)
  }

  return { execute }
}

import { startTurnStream } from './turn-stream.ts'
import { toolSummary } from '../acp/progress-summary.ts'
import { isRecord } from '../acp/session-updates.ts'
import { projectTurnV1, replyPreviewLimit } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import type { ToolPermission } from '../acp/event-collapser.ts'
import { EventCollapser, fallbackPermissionOptions } from '../acp/event-collapser.ts'
import type { ToolKind } from '../acp/session-updates.ts'
import { routinePermissionLifetime } from './background-approval.ts'
import { screenPermissionRequest } from './permission-screen.ts'
import { stripOpening } from './receipt-text.ts'
import { createWebToolTrace } from './web-tool-trace.ts'
import { createTurnProgress } from './turn-progress.ts'
import { isReportEdit } from './worker-attempt-context.ts'
import { findTaskThread, recordTaskThreadOutput, setTaskThreadStatusLabel } from '../db/task-threads.ts'
import { readRootOpening, saveTaskUsage, taskActivity } from '../db/primary-tasks.ts'
import { recordOperation } from '../db/steering.ts'
import type { WorkerContext } from './primary-worker.ts'
import type { prepareWorkerAttempt } from './worker-attempt-environment.ts'
import type { mountWorkerTools } from './worker-tools.ts'

const writeKinds = new Set<ToolKind>(['execute', 'edit', 'delete', 'move', 'other'])
const deferredSubagentTools = new Set(['invoke_subagent', 'send_message'])
const subagentTools = new Set([...deferredSubagentTools, 'manage_subagents'])
const maxResultBytes = 1024 * 1024

function allowOnce(options: ToolPermission['options']) {
  const candidates = options === undefined ? fallbackPermissionOptions : options
  const once = candidates.filter(({ kind }) => kind === 'allow_once')
  const id = once[0]?.optionId
  if (once.length === 1 && id && candidates.filter(({ optionId }) => optionId === id).length === 1) {
    return { outcome: 'selected' as const, optionId: id }
  }
}

export function workerAttemptEvents(ctx: WorkerContext, task: TurnV2, signal: AbortSignal, stream: { published?: string },
  { cwd, directory, thread, project, syncDirectory, nativeScoped, cleanup, input }: Exclude<Awaited<ReturnType<typeof prepareWorkerAttempt>>, { error: string }>) {
  const compact = input.operationKind === 'compact'
  const { db } = ctx
  const collapser = new EventCollapser()
  const traceWebTool = createWebToolTrace(task, collapser)
  const interactive = thread && !compact ? startTurnStream(db, task, ctx.events) : undefined
  const progress = createTurnProgress(projectTurnV1(task), ctx.events, 2, Date.now, Boolean(interactive))
  const chunks: string[] = []
  let preview = ''
  let sidebarPreview = ''
  let publishedSidebar = ''
  let sidebarTimer: ReturnType<typeof setTimeout> | undefined
  const opening = readRootOpening(db, task)
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let previewSuppressed = compact
  let resultBytes = 0
  let lastActivity = 0
  const reportedOperations = new Set<string>()
  const deferredSubagentReceipts = new Set<string>()
  const permissionLifetimeMs = task.source === 'routine'
    ? routinePermissionLifetime(ctx.routinePermissionLifetimeMs) : ctx.permissionLifetimeMs ?? 15 * 60_000
  function publishSidebar() {
    clearTimeout(sidebarTimer)
    sidebarTimer = undefined
    if (signal.aborted) return
    const text = stripOpening(sidebarPreview, opening)
    if (!text.trim() || text === publishedSidebar || opening?.startsWith(sidebarPreview.trimStart())) return
    publishedSidebar = text
    if (recordTaskThreadOutput(db, task.sessionId, Date.now(), text)) ctx.threadHooks?.publish(task.sessionId)
  }
  function recordSidebarChunk(chunk: string) {
    if (sidebarPreview.length >= 1024) return
    sidebarPreview = (sidebarPreview + chunk).slice(0, 1024)
    if (!publishedSidebar) publishSidebar()
    else sidebarTimer ??= setTimeout(publishSidebar, 80).unref()
  }
  function publishPreview() {
    previewTimer = undefined
    if (signal.aborted || previewSuppressed) return
    if (opening?.startsWith(preview.trimStart())) return
    const text = stripOpening(preview, opening)
    // A fresh attempt can continue an existing prefix. Otherwise keep it visible until the final reply arrives.
    if (!text.trim() || text === stream.published || (stream.published && !text.startsWith(stream.published))) return
    stream.published = text
    ctx.events.replyPreview(task, text, thread ? 2 : undefined)
  }
  function previewChunk(chunk: string) {
    if (!chunk || preview.length >= replyPreviewLimit || signal.aborted || previewSuppressed) return
    preview = (preview + chunk).slice(0, replyPreviewLimit)
    if (stream.published === undefined) publishPreview()
    else previewTimer ??= setTimeout(publishPreview, 80).unref()
  }
  const writes = new Set<string>()
  let drainedWrite = Promise.withResolvers<void>()
  function trackWrite(id: string, finished: boolean) {
    if (!finished) writes.add(id)
    else if (writes.delete(id) && !writes.size) {
      drainedWrite.resolve()
      drainedWrite = Promise.withResolvers<void>()
    }
  }
  function operation(id: string, target: string | null, status: 'dispatched_unknown' | 'succeeded' | 'failed', options: { confirmObserved?: boolean; allowCancelling?: boolean } = {}) {
    const receipt = recordOperation(db, task, id, target, status, Date.now(), options)
    if (receipt && interactive) trackWrite(id, status !== 'dispatched_unknown')
    if (receipt) ctx.events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
    return Boolean(receipt)
  }
  function observeOperation(update: Parameters<Parameters<AgentExecutor['execute']>[0]['onUpdate']>[0], tools: Pick<ReturnType<typeof mountWorkerTools>, 'governs'> | undefined) {
    if (!('toolCallId' in update)) return
    const { toolCallId: id, status } = update
    const identity = collapser.toolIdentity(update.sessionId, id)
    const name = identity?.name
    if (name?.startsWith('mcp_') && tools?.governs(name)) return
    const isDeferredSubagent = deferredSubagentReceipts.has(id)
      || Boolean(name && deferredSubagentTools.has(name))
      || Boolean(identity?.title && deferredSubagentTools.has(identity.title))
    if (!reportedOperations.has(id) && !isDeferredSubagent && !writeKinds.has(collapser.toolKind(update.sessionId, id))) return
    if (status === 'in_progress' || status === 'completed' || status === 'failed') {
      if (!reportedOperations.has(id)) {
        reportedOperations.add(id)
        operation(id, null, 'dispatched_unknown', { allowCancelling: true })
        if (isDeferredSubagent && status !== 'failed') deferredSubagentReceipts.add(id)
      }
      if (status === 'failed') {
        deferredSubagentReceipts.delete(id)
        operation(id, null, 'failed', { allowCancelling: true })
      } else if (status === 'completed') {
        if (isDeferredSubagent) deferredSubagentReceipts.add(id)
        else operation(id, null, 'succeeded', { allowCancelling: true })
      }
    }
  }
  function settleDeferredSubagents() {
    for (const id of deferredSubagentReceipts) operation(id, null, 'succeeded', { allowCancelling: true })
    deferredSubagentReceipts.clear()
  }

  function interactiveUpdate(update: Parameters<Parameters<AgentExecutor['execute']>[0]['onUpdate']>[0]) {
    if (!interactive) return
    if (update.type === 'agent_message_chunk') {
      recordSidebarChunk(update.text)
      if (previewSuppressed) return
      chunks.push(update.text)
      interactive.append(update.text)
      previewChunk(update.text)
    } else if ('toolCallId' in update) {
      const kind = collapser.toolKind(update.sessionId, update.toolCallId)
      const entry = collapser.toolIdentity(update.sessionId, update.toolCallId)
      if (kind !== 'think') {
        interactive.freeze()
        publishSidebar()
        sidebarPreview = ''
      }
      const label = !signal.aborted && update.status === 'in_progress'
        ? toolSummary(kind, entry?.name, entry?.title, entry?.description)
        : undefined
      if (label && setTaskThreadStatusLabel(db, task.sessionId, label, Date.now())) ctx.threadHooks?.publish(task.sessionId)
      if (update.status === 'failed' || (update.status === 'completed' && !deferredSubagentReceipts.has(update.toolCallId))) trackWrite(update.toolCallId, true)
      else if (writeKinds.has(kind) || deferredSubagentReceipts.has(update.toolCallId)) trackWrite(update.toolCallId, false)
    }
  }
  function handlers(tools: () => Pick<ReturnType<typeof mountWorkerTools>, 'governs'> | undefined): Pick<Parameters<AgentExecutor['execute']>[0],
  'onDrainingUpdate' | 'onUpdate' | 'onPermission' | 'pendingWrite'> {
    return {
      pendingWrite: () => writes.size ? drainedWrite.promise : undefined,
      onDrainingUpdate(update) {
        collapser.consumeUpdate(update)
        interactiveUpdate(update)
        traceWebTool(update)
        observeOperation(update, tools())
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
        traceWebTool(update)
        observeOperation(update, tools())
        if (interactive) { interactiveUpdate(update); return }
        if (event.type === 'text') {
          if (resultBytes < maxResultBytes) {
            const chunk = event.text.slice(0, maxResultBytes - resultBytes)
            chunks.push(chunk)
            previewChunk(chunk)
            resultBytes += Buffer.byteLength(event.text)
          }
        } else {
          progress.observe(event.summary ?? event.label)
          if (!compact && event.summary) {
            if (thread && setTaskThreadStatusLabel(db, task.sessionId, event.summary, now)) {
              ctx.threadHooks?.publish(task.sessionId)
            }
          }
        }
      },
      async onPermission(request, requestSignal) {
        const permissionSignal = AbortSignal.any([signal, requestSignal])
        if (permissionSignal.aborted || previewSuppressed || compact) return { outcome: 'cancelled' }
        const { toolCallId, name, title } = request.toolCall
        const identity = collapser.toolIdentity(request.sessionId, toolCallId)
        const exactTool = name ?? identity?.name
        const tool = exactTool ?? title ?? identity?.title
        const isDeferredSubagent = Boolean(exactTool && deferredSubagentTools.has(exactTool))
        const allow = allowOnce(request.options)
        if (allow && tool && tools()?.governs(tool)) return allow
        const { kind: actualKind, presentation: permission } = collapser.classifyPermission(request)
        const beforeAllow = writeKinds.has(actualKind) || isDeferredSubagent ? () => {
          const recorded = operation(toolCallId, permission.targetSummary, 'dispatched_unknown', { confirmObserved: reportedOperations.has(toolCallId) })
          if (recorded) {
            reportedOperations.add(toolCallId)
            if (isDeferredSubagent) deferredSubagentReceipts.add(toolCallId)
          }
          return recorded
        } : undefined
        if (allow && exactTool && subagentTools.has(exactTool)) {
          if (!isDeferredSubagent) return allow
          const recorded = beforeAllow?.() ?? true
          return recorded && !permissionSignal.aborted ? allow : { outcome: 'cancelled' }
        }
        if (allow) {
          const trustedSource = task.source === 'worker' || task.source === 'routine'
          const rawInput = request.toolCall.rawInput
          if (actualKind === 'read' || actualKind === 'search' || (trustedSource && (actualKind === 'fetch'
            || (actualKind === 'edit' && isReportEdit(request.toolCall, cwd, directory))))) return allow
          if (ctx.permissionChannel) {
            const decision = await screenPermissionRequest({
              tool, kind: actualKind, title: title ?? identity?.title, rawInput, cwd,
              locations: request.toolCall.locations, target: identity?.workPath ?? permission.targetSummary,
            }, permissionSignal, ctx.permissionChannel, {
              role: 'micro', origin: 'router_intent', productSessionId: task.sessionId, turnId: task.id, turnGeneration: task.generation,
            })
            if (permissionSignal.aborted) return { outcome: 'cancelled' }
            if (decision === 'allow') {
              const recorded = beforeAllow?.() ?? true
              return recorded && !permissionSignal.aborted ? allow : { outcome: 'cancelled' }
            }
          } else {
            const sandboxCommand = trustedSource && nativeScoped && actualKind === 'execute' && tool === 'run_command'
              && isRecord(rawInput) && typeof rawInput.CommandLine === 'string' && (rawInput.BypassSandbox === undefined || rawInput.BypassSandbox === false)
            if (sandboxCommand || (project && tool && ['read_file', 'list_dir', 'grep_search', 'find_by_name', 'write_file', 'edit_file', 'run_command'].includes(tool))) return allow
          }
        }
        const decision = await ctx.permissions.request(projectTurnV1(task), toolCallId, permission,
          permissionSignal, progress, { lifetimeMs: permissionLifetimeMs, beforeAllow })
        return permissionSignal.aborted ? { outcome: 'cancelled' } : decision
      },
    }
  }
  return {
    chunks, opening, progress, handlers, interactive, publishSidebar, settleDeferredSubagents,
    suppressPreview() {
      previewSuppressed = true
      clearTimeout(previewTimer)
      previewTimer = undefined
    },
    async stop(quiescence?: Promise<unknown>) {
      clearTimeout(previewTimer)
      clearTimeout(sidebarTimer)
      interactive?.flush()
      progress.stop()
      try { await quiescence } finally { await cleanup() }
    },
  }
}

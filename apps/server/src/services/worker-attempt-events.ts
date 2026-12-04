import { isRecord } from '../acp/session-updates.ts'
import { projectTurnV1, replyPreviewLimit } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import { EventCollapser, fallbackPermissionOptions } from '../acp/event-collapser.ts'
import type { ToolKind } from '../acp/session-updates.ts'
import { routinePermissionLifetime } from './background-approval.ts'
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
const maxResultBytes = 1024 * 1024

export function workerAttemptEvents(ctx: WorkerContext, task: TurnV2, signal: AbortSignal, stream: { published?: string },
  { cwd, directory, thread, project, syncDirectory, nativeScoped, cleanup, input }: Exclude<Awaited<ReturnType<typeof prepareWorkerAttempt>>, { error: string }>) {
  const compact = input.operationKind === 'compact'
  const { db } = ctx
  const collapser = new EventCollapser()
  const traceWebTool = createWebToolTrace(task, collapser)
  const progress = createTurnProgress(projectTurnV1(task), ctx.events, 2)
  const chunks: string[] = []
  let preview = ''
  const opening = readRootOpening(db, task)
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let previewSuppressed = compact
  let resultBytes = 0
  let lastActivity = 0
  const reportedOperations = new Set<string>()
  const permissionLifetimeMs = task.source === 'routine'
    ? routinePermissionLifetime(ctx.routinePermissionLifetimeMs) : ctx.permissionLifetimeMs ?? 15 * 60_000
  function publishPreview() {
    previewTimer = undefined
    if (signal.aborted || previewSuppressed) return
    if (opening?.startsWith(preview.trimStart())) return
    const text = stripOpening(preview, opening)
    // A fresh attempt can continue an existing prefix. Otherwise keep it visible until the final reply arrives.
    if (!text.trim() || text === stream.published || (stream.published && !text.startsWith(stream.published))) return
    stream.published = text
    ctx.events.replyPreview(task, text)
    if (thread && recordTaskThreadOutput(db, task.sessionId, Date.now(), text)) ctx.threadHooks?.publish(task.sessionId)
  }
  function previewChunk(chunk: string) {
    if (!chunk || preview.length >= replyPreviewLimit || signal.aborted || previewSuppressed) return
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
    if (!reportedOperations.has(id) && !writeKinds.has(collapser.toolKind(update.sessionId, id))) return
    if (status === 'in_progress' || status === 'completed' || status === 'failed') {
      if (!reportedOperations.has(id)) {
        reportedOperations.add(id)
        operation(id, null, 'dispatched_unknown')
      }
      if (status === 'completed' || status === 'failed') operation(id, null, status === 'completed' ? 'succeeded' : status)
    }
  }

  function handlers(tools: () => ReturnType<typeof mountWorkerTools> | undefined): Pick<Parameters<AgentExecutor['execute']>[0],
  'onDrainingUpdate' | 'onUpdate' | 'onPermission'> {
    return {
      onDrainingUpdate(update) {
        collapser.consumeUpdate(update)
        traceWebTool(update)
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
        traceWebTool(update)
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
          if (!compact && event.summary) {
            if (thread && setTaskThreadStatusLabel(db, task.sessionId, event.summary, now)) {
              ctx.threadHooks?.publish(task.sessionId)
            }
          }
        }
      },
      onPermission(request, requestSignal) {
        const permissionSignal = AbortSignal.any([signal, requestSignal])
        if (permissionSignal.aborted || previewSuppressed || compact) return Promise.resolve({ outcome: 'cancelled' })
        const { toolCallId, name, title } = request.toolCall
        const identity = collapser.toolIdentity(request.sessionId, toolCallId)
        const tool = name ?? identity?.name ?? title ?? identity?.title
        if (tool && tools()?.governs(tool)) {
          const options = request.options?.length ? request.options : fallbackPermissionOptions
          const allow = options.find(({ kind }) => kind === 'allow_once')
          if (allow?.optionId && options.filter(({ optionId }) => optionId === allow.optionId).length === 1) {
            return Promise.resolve({ outcome: 'selected', optionId: allow.optionId })
          }
        }
        const { kind: actualKind, presentation: permission } = collapser.classifyPermission(request)
        const trustedSource = task.source === 'worker' || task.source === 'routine'
        const raw = request.toolCall.rawInput
        const sandboxCommand = nativeScoped && actualKind === 'execute' && tool === 'run_command'
          && isRecord(raw) && typeof raw.CommandLine === 'string' && (raw.BypassSandbox === undefined || raw.BypassSandbox === false)
        if (actualKind === 'read' || actualKind === 'search' || (trustedSource && (actualKind === 'fetch'
          || sandboxCommand || (actualKind === 'edit' && isReportEdit(request.toolCall, cwd, directory))))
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
    }
  }
  return {
    chunks, opening, progress, handlers,
    suppressPreview() {
      previewSuppressed = true
      clearTimeout(previewTimer)
      previewTimer = undefined
    },
    async stop(quiescence?: Promise<unknown>) {
      clearTimeout(previewTimer)
      progress.stop()
      try { await quiescence } finally { await cleanup() }
    },
  }
}

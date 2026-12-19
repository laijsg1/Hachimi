import { addAbortListener } from 'node:events'
import { startTurnStream } from './turn-stream.ts'
import { parseModelJson } from '../acp/model-json.ts'
import { isSilentThreadItemTool, toolSummary } from '../acp/progress-summary.ts'
import { isRecord } from '../acp/session-updates.ts'
import type { AcpSessionUpdate, ToolKind } from '../acp/session-updates.ts'
import { projectTurnV1, replyPreviewLimit } from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import type { AgentExecutor } from '../acp/agent-executor.ts'
import type { ToolPermission } from '../acp/event-collapser.ts'
import { effectiveToolName, EventCollapser, fallbackPermissionOptions } from '../acp/event-collapser.ts'
import { routinePermissionLifetime } from './background-approval.ts'
import { screenPermissionRequest } from './permission-screen.ts'
import { stripOpening } from './receipt-text.ts'
import { createWebToolTrace } from './web-tool-trace.ts'
import { createTurnProgress } from './turn-progress.ts'
import { isReportEdit } from './worker-attempt-context.ts'
import { findTaskThread, recordTaskThreadOutput, setTaskThreadStatusLabel } from '../db/task-threads.ts'
import { readRootOpening, saveTaskUsage, taskActivity } from '../db/primary-tasks.ts'
import { deleteProvisionalOperation, recordOperation, workerExtendedSilenceTimeoutMs, workerStaleAfterTextGraceMs, workerWatchdogTimeoutMs } from '../db/steering.ts'
import type { WorkerContext } from './primary-worker.ts'
import type { prepareWorkerAttempt } from './worker-attempt-environment.ts'
import type { mountWorkerTools } from './worker-tools.ts'

export type StaleBackgroundVerdict = 'final_reply' | 'progress_update'
export type StaleBackgroundClassifier = (text: string, signal: AbortSignal) => Promise<StaleBackgroundVerdict | undefined>
export type WorkerAttemptMonitor = {
  task: TurnV2
  silenceDeadline: () => number | undefined
  checkStaleAutoDeliver: (now: number) => 'none' | 'pending' | 'keep_waiting' | 'auto_deliver'
  hasPendingPermission: () => boolean
}

async function classifyStaleReplyWithChannel(
  channel: NonNullable<WorkerContext['permissionChannel']>,
  text: string,
  task: TurnV2,
  signal: AbortSignal,
): Promise<StaleBackgroundVerdict | undefined> {
  const tail = text.trim().slice(-1500)
  const prompt = [
    'Classify the assistant\'s latest streamed text into exactly one JSON object.',
    '- {"kind":"final_reply"} if it already reads like a complete answer, verification summary, final report, or asking the user for confirmation/next step.',
    '- {"kind":"progress_update"} if it is only a brief interim progress update stating a background command/build/test is still running and to keep waiting.',
    'Output ONLY valid JSON with no extra prose.',
    '<assistant_text>',
    tail.replaceAll('</assistant_text>', '&lt;/assistant_text&gt;'),
    '</assistant_text>',
  ].join('\n')
  const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)])
  try {
    const output = await channel.infer(
      'hydrogen',
      prompt,
      timeoutSignal,
      { role: 'micro', origin: 'router_intent', productSessionId: task.sessionId, turnId: task.id, turnGeneration: task.generation },
      'foreground',
    )
    if (timeoutSignal.aborted || !output) return undefined
    const parsed = parseModelJson(output) as { kind?: unknown } | undefined
    if (parsed && (parsed.kind === 'final_reply' || parsed.kind === 'progress_update')) return parsed.kind
    return undefined
  } catch {
    return undefined
  }
}

const writeKinds = new Set<ToolKind>(['execute', 'edit', 'delete', 'move', 'other'])
const deferredSubagentTools = new Set(['invoke_subagent', 'send_message'])
const subagentTools = new Set([...deferredSubagentTools, 'manage_subagents'])
const maxResultBytes = 1024 * 1024

function safeOperationTargetSummary(kind: ToolKind, trustedName?: string, subagentType?: string, fallback?: string | null) {
  if (trustedName === 'invoke_subagent') return subagentType === 'self' ? '子代理协作任务（self）' : '子代理协作任务'
  if (trustedName === 'send_message') return '子代理协作消息'
  if (kind === 'execute') return '后台命令'
  if (kind === 'edit') return '工作区文件'
  if (kind === 'delete') return '删除文件或目录'
  if (kind === 'move') return '移动文件或目录'
  if (kind === 'switch_mode') return '切换执行器模式'
  return fallback ?? '执行器工具'
}

export function governedToolName(name: string | undefined, rawInput: unknown): string | undefined {
  if (name !== 'call_mcp_tool' || !isRecord(rawInput)) return name
  const { ServerName, ToolName } = rawInput
  if (typeof ServerName !== 'string' || typeof ToolName !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(ToolName)) return name
  return 'mcp_' + ServerName + '_' + ToolName
}

function entryMcpInput(entry: { mcpServer?: string; mcpTool?: string } | undefined) {
  return entry?.mcpServer !== undefined || entry?.mcpTool !== undefined
    ? { ServerName: entry.mcpServer, ToolName: entry.mcpTool }
    : undefined
}

function allowOnce(options: ToolPermission['options']) {
  const candidates = options === undefined ? fallbackPermissionOptions : options
  const once = candidates.filter(({ kind }) => kind === 'allow_once')
  const id = once[0]?.optionId
  if (once.length === 1 && id && candidates.filter(({ optionId }) => optionId === id).length === 1) {
    return { outcome: 'selected' as const, optionId: id }
  }
}

export function workerAttemptEvents(ctx: WorkerContext, task: TurnV2, signal: AbortSignal, stream: { published?: string },
  { cwd, directory, thread, project, syncDirectory, nativeScoped, cleanup, input }: Exclude<Awaited<ReturnType<typeof prepareWorkerAttempt>>, { error: string }>,
  options?: { isStale?: () => boolean; redact?: (text: string) => string; hasPendingWaitOrTakeover?: () => boolean }) {
  const compact = input.operationKind === 'compact'
  const { db } = ctx
  const nowFn = ctx.now ?? Date.now
  const watchdogTimeoutMs = ctx.workerWatchdogTimeoutMs ?? workerWatchdogTimeoutMs
  const extendedSilenceTimeoutMs = ctx.workerExtendedSilenceTimeoutMs ?? workerExtendedSilenceTimeoutMs
  const staleAfterTextGraceMs = ctx.workerStaleAfterTextGraceMs ?? workerStaleAfterTextGraceMs
  const collapser = new EventCollapser()
  const traceWebTool = createWebToolTrace(task, collapser)
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let previewSuppressed = compact
  const stale = () => Boolean(options?.isStale?.())
  const interactive = thread && !compact
    ? startTurnStream(db, task, ctx.events, { shouldSuppress: stale, redact: options?.redact })
    : undefined
  let activeExecution = false
  let lastActivity = 0
  let progressSeq = 0
  let lastMeaningfulSeq = 0
  let lastSubstantiveTextSeq = 0
  let lastToolLaunchSeq = 0
  let lastMeaningfulProgressAtMs = nowFn()
  let lastSubstantiveTextAtMs = 0
  type ToolSilenceEntry =
    | { state: 'active'; startedAtMs: number; lastProgressAtMs: number; status: 'pending' | 'in_progress' }
    | { state: 'terminal' }
  const toolStates = new Map<string, ToolSilenceEntry>()
  const subagentCalls = new Map<string, { state: 'launched' | 'acked' | 'failed'; deadlineMs: number }>()
  let staleClassification: { textSeq: number; verdict: StaleBackgroundVerdict } | undefined
  let staleClassifyInFlight: { textSeq: number; promise: Promise<void> } | undefined
  let classifiedAutoDeliverText: string | undefined
  const deadlineKey = `${task.id}:${task.generation}`
  function recordMeaningfulProgress(atMs: number, forceDb = false) {
    lastMeaningfulProgressAtMs = Math.max(lastMeaningfulProgressAtMs, atMs)
    if (forceDb || atMs - lastActivity >= 1000) {
      lastActivity = Math.max(lastActivity, atMs)
      taskActivity(db, task, atMs)
      if (thread && recordTaskThreadOutput(db, task.sessionId, atMs)) ctx.threadHooks?.publish(task.sessionId)
    }
  }
  const onPermissionApproved = (atMs: number) => {
    if (!activeExecution || signal.aborted) return
    lastMeaningfulSeq = ++progressSeq
    classifiedAutoDeliverText = undefined
    staleClassification = undefined
    recordMeaningfulProgress(atMs, true)
  }
  const onBrokerExecution = (atMs: number) => {
    if (!activeExecution || signal.aborted) return
    lastMeaningfulSeq = ++progressSeq
    classifiedAutoDeliverText = undefined
    staleClassification = undefined
    recordMeaningfulProgress(atMs, true)
  }
  const progress = createTurnProgress(projectTurnV1(task), ctx.events, 2, nowFn, Boolean(interactive), undefined, onBrokerExecution, onPermissionApproved)
  const chunks: string[] = []
  let preview = ''
  const opening = readRootOpening(db, task)
  let resultBytes = 0
  const reportedOperations = new Set<string>()
  const deferredSubagentReceipts = new Set<string>()
  const confirmedWriteSubagent = new Set<string>()
  const provisionalReceiptIds = new Map<string, string>()
  const permissionLifetimeMs = task.source === 'routine'
    ? routinePermissionLifetime(ctx.routinePermissionLifetimeMs) : ctx.permissionLifetimeMs ?? 15 * 60_000
  function discardOutput() {
    previewSuppressed = true
    clearTimeout(previewTimer)
    previewTimer = undefined
    preview = ''
    chunks.length = 0
    classifiedAutoDeliverText = undefined
    staleClassification = undefined
    interactive?.discard()
  }
  function publishPreview() {
    previewTimer = undefined
    if (signal.aborted || previewSuppressed) return
    if (stale()) {
      discardOutput()
      return
    }
    if (opening?.startsWith(preview.trimStart())) return
    const text = stripOpening(preview, opening)
    // A fresh attempt can continue an existing prefix. Otherwise keep it visible until the final reply arrives.
    if (!text.trim() || text === stream.published || (stream.published && !text.startsWith(stream.published))) return
    stream.published = text
    ctx.events.replyPreview(task, text, thread ? 2 : undefined)
  }
  function previewChunk(chunk: string) {
    if (!chunk || preview.length >= replyPreviewLimit || signal.aborted || previewSuppressed) return
    if (stale()) {
      discardOutput()
      return
    }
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
  function classifyCall(
    toolCallId: string,
    entry: ReturnType<EventCollapser['toolIdentity']>,
    fallbackName?: string,
  ) {
    const conflicted = Boolean(entry?.identityConflict)
    if (entry?.sawWriteCapable || conflicted) {
      confirmedWriteSubagent.add(toolCallId)
      provisionalReceiptIds.delete(toolCallId)
    }
    const trustedName = conflicted ? undefined : (entry?.name ?? fallbackName)
    const isVerifiedReadOnlyResearch = !conflicted
      && !entry?.sawWriteCapable
      && !confirmedWriteSubagent.has(toolCallId)
      && trustedName === 'invoke_subagent'
      && entry?.subagentType === 'research'
      && (entry?.subagentWorkspace === undefined || entry.subagentWorkspace === 'inherit')
    const wasDeferredSubagent = Boolean(entry?.name && deferredSubagentTools.has(entry.name))
      || Boolean(fallbackName && deferredSubagentTools.has(fallbackName))
      || Boolean(entry?.title && deferredSubagentTools.has(entry.title))
    const isDeferredSubagent = deferredSubagentReceipts.has(toolCallId)
      || (confirmedWriteSubagent.has(toolCallId) && wasDeferredSubagent)
      || trustedName === 'send_message'
      || (trustedName === 'invoke_subagent' && !isVerifiedReadOnlyResearch)
      || (!trustedName && Boolean(entry?.title && deferredSubagentTools.has(entry.title)))
    return { conflicted, trustedName, isVerifiedReadOnlyResearch, isDeferredSubagent }
  }
  function operation(id: string, target: string | null, status: 'dispatched_unknown' | 'succeeded' | 'failed',
    options: { confirmObserved?: boolean; claimPermission?: boolean; allowCancelling?: boolean } = {}) {
    const receipt = recordOperation(db, task, id, target, status, Date.now(), options)
    if (receipt && interactive) trackWrite(id, status !== 'dispatched_unknown')
    if (receipt) ctx.events.persistent({ type: 'receipt.updated', sessionId: task.sessionId, receipt })
    return receipt
  }
  function reconcileReadOnlySubagent(id: string) {
    trackWrite(id, true)
    const ownedReceiptId = provisionalReceiptIds.get(id)
    if (!ownedReceiptId) return
    const deleted = deleteProvisionalOperation(db, task, ownedReceiptId, id)
    if (!deleted) return
    provisionalReceiptIds.delete(id)
    deferredSubagentReceipts.delete(id)
    reportedOperations.delete(id)
    ctx.events.persistent({
      type: 'receipt.updated',
      sessionId: task.sessionId,
      receipt: {
        ...deleted,
        status: 'succeeded',
        updatedAtMs: Math.max(Date.now(), deleted.updatedAtMs),
      },
    })
  }
  function observeOperation(update: Parameters<Parameters<AgentExecutor['execute']>[0]['onUpdate']>[0], tools: Pick<ReturnType<typeof mountWorkerTools>, 'governs'> | undefined) {
    if (!('toolCallId' in update)) return
    const { toolCallId: id, status } = update
    const identity = collapser.toolIdentity(update.sessionId, id)
    const { conflicted, trustedName, isVerifiedReadOnlyResearch, isDeferredSubagent } = classifyCall(id, identity)
    const governedName = governedToolName(trustedName, entryMcpInput(identity))
    if (!conflicted && governedName?.startsWith('mcp_') && tools?.governs(governedName)) return
    if (isVerifiedReadOnlyResearch) {
      reconcileReadOnlySubagent(id)
      return
    }
    const kind = collapser.toolKind(update.sessionId, id)
    if (!reportedOperations.has(id) && !isDeferredSubagent && !conflicted && !writeKinds.has(kind)) return
    if (status === 'in_progress' || status === 'completed' || status === 'failed') {
      const safeTarget = safeOperationTargetSummary(kind, trustedName, identity?.subagentType)
      if (!reportedOperations.has(id)) {
        const receipt = operation(id, safeTarget, 'dispatched_unknown', { allowCancelling: true, claimPermission: false })
        if (receipt) {
          reportedOperations.add(id)
          if (isDeferredSubagent && status !== 'failed') {
            deferredSubagentReceipts.add(id)
            const eligibleProvisional = (trustedName === 'invoke_subagent' || (!trustedName && identity?.title === 'invoke_subagent'))
              && identity?.subagentType === undefined
              && !identity?.identityConflict
              && !identity?.sawWriteCapable
              && !confirmedWriteSubagent.has(id)
            if (eligibleProvisional) provisionalReceiptIds.set(id, receipt.id)
            else confirmedWriteSubagent.add(id)
          }
        }
      }
      if (status === 'failed') {
        provisionalReceiptIds.delete(id)
        deferredSubagentReceipts.delete(id)
        operation(id, safeTarget, 'failed', { allowCancelling: true })
      } else if (status === 'completed') {
        if (isDeferredSubagent) deferredSubagentReceipts.add(id)
        else {
          provisionalReceiptIds.delete(id)
          operation(id, safeTarget, 'succeeded', { allowCancelling: true })
        }
      }
    }
  }
  function settleDeferredSubagents() {
    for (const id of deferredSubagentReceipts) operation(id, null, 'succeeded', { allowCancelling: true })
    deferredSubagentReceipts.clear()
    provisionalReceiptIds.clear()
  }

  function silenceDeadline(): number | undefined {
    if (!activeExecution || compact || signal.aborted || progress.hasPendingPermission()) return undefined
    let deadline: number | undefined
    for (const entry of toolStates.values()) {
      if (entry.state === 'active') {
        deadline = Math.max(deadline ?? 0, entry.lastProgressAtMs + extendedSilenceTimeoutMs)
      }
    }
    for (const entry of subagentCalls.values()) {
      if (entry.state !== 'failed') {
        deadline = Math.max(deadline ?? 0, entry.deadlineMs)
      }
    }
    const brokerDeadline = progress.brokerExecutionDeadline(extendedSilenceTimeoutMs)
    if (brokerDeadline !== undefined) {
      deadline = Math.max(deadline ?? 0, brokerDeadline)
    }
    return deadline
  }

  function peekAssembledText() {
    return stripOpening(interactive ? interactive.peekFinalText() : chunks.join(''), opening).trim()
  }

  function checkStaleAutoDeliver(now: number): 'none' | 'pending' | 'keep_waiting' | 'auto_deliver' {
    if (task.source !== 'worker' || !activeExecution || compact || signal.aborted || stale()
      || progress.hasPendingPermission() || progress.hasActiveBrokerExecution() || options?.hasPendingWaitOrTakeover?.()) {
      return 'none'
    }
    for (const entry of subagentCalls.values()) {
      if (entry.state !== 'failed') return 'none'
    }
    if (lastSubstantiveTextAtMs <= 0 || lastSubstantiveTextSeq <= lastToolLaunchSeq) return 'none'
    if (lastMeaningfulSeq !== lastSubstantiveTextSeq) return 'none'
    if (now - lastSubstantiveTextAtMs < staleAfterTextGraceMs) return 'none'

    let activeTools = 0
    for (const entry of toolStates.values()) {
      if (entry.state !== 'active') continue
      activeTools++
      if (lastSubstantiveTextAtMs - entry.lastProgressAtMs < watchdogTimeoutMs) return 'none'
    }
    if (activeTools === 0) return 'none'
    const text = peekAssembledText()
    if (!text) return 'none'

    if (staleClassification?.textSeq === lastSubstantiveTextSeq) {
      return staleClassification.verdict === 'final_reply' && classifiedAutoDeliverText ? 'auto_deliver' : 'keep_waiting'
    }
    if (staleClassifyInFlight?.textSeq === lastSubstantiveTextSeq) {
      return 'pending'
    }
    const targetTextSeq = lastSubstantiveTextSeq
    const candidateSnapshot = text
    if (!ctx.classifyStaleBackgroundReply && !ctx.permissionChannel) {
      staleClassification = { textSeq: targetTextSeq, verdict: 'progress_update' }
      return 'keep_waiting'
    }
    const promise = (async () => {
      let verdict: StaleBackgroundVerdict | undefined
      try {
        if (ctx.classifyStaleBackgroundReply) {
          verdict = await ctx.classifyStaleBackgroundReply(candidateSnapshot, signal)
        } else if (ctx.permissionChannel) {
          verdict = await classifyStaleReplyWithChannel(ctx.permissionChannel, candidateSnapshot, task, signal)
        }
      } catch {
        verdict = undefined
      }
      if (!activeExecution || signal.aborted || stale() || lastSubstantiveTextSeq !== targetTextSeq || lastMeaningfulSeq !== targetTextSeq) return
      const resolved: StaleBackgroundVerdict = verdict === 'final_reply' ? 'final_reply' : 'progress_update'
      staleClassification = { textSeq: targetTextSeq, verdict: resolved }
      if (resolved === 'final_reply') {
        classifiedAutoDeliverText = candidateSnapshot
        ctx.onStaleAutoDeliverReady?.()
      }
    })().finally(() => {
      if (staleClassifyInFlight?.promise === promise) staleClassifyInFlight = undefined
    })
    staleClassifyInFlight = { textSeq: targetTextSeq, promise }
    return 'pending'
  }

  function beginExecution(attemptSignal: AbortSignal) {
    if (compact || attemptSignal.aborted || signal.aborted) return () => {}
    activeExecution = true
    const startNow = nowFn()
    lastMeaningfulProgressAtMs = Math.max(lastMeaningfulProgressAtMs, startNow)
    const monitor: WorkerAttemptMonitor = {
      task,
      silenceDeadline,
      checkStaleAutoDeliver,
      hasPendingPermission: () => progress.hasPendingPermission(),
    }
    ctx.attemptDeadlines?.set(deadlineKey, silenceDeadline)
    ctx.attemptMonitors?.set(deadlineKey, monitor)
    let disarmed = false
    const disarm = () => {
      if (disarmed) return
      disarmed = true
      activeExecution = false
      abortSub[Symbol.dispose]()
      if (ctx.attemptDeadlines?.get(deadlineKey) === silenceDeadline) {
        ctx.attemptDeadlines.delete(deadlineKey)
      }
      if (ctx.attemptMonitors?.get(deadlineKey) === monitor) {
        ctx.attemptMonitors.delete(deadlineKey)
      }
    }
    const abortSub = addAbortListener(attemptSignal, disarm)
    return disarm
  }

  function trackToolSilence(update: Extract<AcpSessionUpdate, { toolCallId: string }>, atMs: number): { progressed: boolean; launched: boolean } {
    const id = update.toolCallId
    const kind = collapser.toolKind(update.sessionId, id)
    const identity = collapser.toolIdentity(update.sessionId, id)
    let progressed = false
    let launched = false
    if (!identity?.identityConflict && isSilentThreadItemTool(effectiveToolName(identity), identity?.title)) {
      toolStates.delete(id)
      return { progressed, launched }
    }
    if (kind === 'think') {
      toolStates.delete(id)
    } else if (update.status === 'completed' || update.status === 'failed') {
      const prev = toolStates.get(id)
      if (prev?.state !== 'terminal') {
        toolStates.set(id, { state: 'terminal' })
        progressed = true
      }
    } else {
      const prev = toolStates.get(id)
      if (prev?.state !== 'terminal') {
        const nextStatus = update.status === 'in_progress'
          ? 'in_progress'
          : update.status === 'pending' || (update.status === undefined && update.type === 'tool_call')
            ? 'pending'
            : undefined
        if (nextStatus !== undefined) {
          if (!prev) {
            toolStates.set(id, { state: 'active', startedAtMs: atMs, lastProgressAtMs: atMs, status: nextStatus })
            launched = true
            progressed = true
          } else if (prev.status === 'pending' && nextStatus === 'in_progress') {
            prev.status = 'in_progress'
            prev.lastProgressAtMs = Math.max(prev.lastProgressAtMs, atMs)
            progressed = true
          }
        }
      }
    }
    const isSubagent = !identity?.identityConflict && (
      deferredSubagentTools.has(identity?.name ?? '')
      || (!identity?.name && deferredSubagentTools.has(identity?.title ?? ''))
    )
    if (!isSubagent) return { progressed, launched }
    const existing = subagentCalls.get(id)
    if (update.status === 'failed') {
      if (existing?.state !== 'failed') progressed = true
      subagentCalls.set(id, { state: 'failed', deadlineMs: 0 })
    } else if (update.status === 'completed') {
      if (existing?.state === 'failed' || existing?.state === 'acked') return { progressed, launched }
      subagentCalls.set(id, { state: 'acked', deadlineMs: atMs + extendedSilenceTimeoutMs })
      progressed = true
    } else {
      if (!existing) {
        subagentCalls.set(id, { state: 'launched', deadlineMs: atMs + extendedSilenceTimeoutMs })
        progressed = true
      }
    }
    return { progressed, launched }
  }

  function interactiveUpdate(update: Parameters<Parameters<AgentExecutor['execute']>[0]['onUpdate']>[0]) {
    if (!interactive) return
    if (stale()) {
      discardOutput()
      return
    }
    if (update.type === 'agent_message_chunk') {
      if (previewSuppressed) return
      chunks.push(update.text)
      interactive.append(update.text)
      previewChunk(update.text)
    } else if ('toolCallId' in update) {
      const kind = collapser.toolKind(update.sessionId, update.toolCallId)
      const entry = collapser.toolIdentity(update.sessionId, update.toolCallId)
      if (!entry?.identityConflict && isSilentThreadItemTool(effectiveToolName(entry), entry?.title)) {
        return
      }
      if (kind !== 'think') {
        interactive.freeze()
      }
      const label = !signal.aborted && update.status === 'in_progress' && !entry?.identityConflict
        ? toolSummary(kind, effectiveToolName(entry), entry?.title, entry?.description)
        : undefined
      if (label && setTaskThreadStatusLabel(db, task.sessionId, label, Date.now())) ctx.threadHooks?.publish(task.sessionId)
      const { isVerifiedReadOnlyResearch, isDeferredSubagent } = classifyCall(update.toolCallId, entry)
      if (isVerifiedReadOnlyResearch) {
        trackWrite(update.toolCallId, true)
      } else if (update.status === 'failed' || (update.status === 'completed' && !deferredSubagentReceipts.has(update.toolCallId))) {
        trackWrite(update.toolCallId, true)
      } else if (writeKinds.has(kind) || deferredSubagentReceipts.has(update.toolCallId) || isDeferredSubagent) {
        trackWrite(update.toolCallId, false)
      }
    }
  }
  function handlers(tools: () => Pick<ReturnType<typeof mountWorkerTools>, 'governs'> | undefined): Pick<Parameters<AgentExecutor['execute']>[0],
  'onDrainingUpdate' | 'onUpdate' | 'onPermission' | 'pendingWrite'> {
    return {
      pendingWrite: () => writes.size ? drainedWrite.promise : undefined,
      onDrainingUpdate(update) {
        collapser.consumeUpdate(update)
        traceWebTool(update)
        observeOperation(update, tools())
        interactiveUpdate(update)
      },
      onUpdate(update) {
        const now = nowFn()
        if (update.type === 'usage_update') saveTaskUsage(db, task, update.usage)
        const event = collapser.consumeUpdate(update)
        let meaningful = false
        if (!compact && activeExecution && 'toolCallId' in update) {
          const tracked = trackToolSilence(update, now)
          meaningful = tracked.progressed
          if (tracked.progressed) {
            lastMeaningfulSeq = ++progressSeq
            if (tracked.launched) lastToolLaunchSeq = lastMeaningfulSeq
            classifiedAutoDeliverText = undefined
            staleClassification = undefined
          }
        }
        if (update.type === 'agent_message_chunk' && update.text.trim().length > 0) {
          meaningful = true
          if (activeExecution) {
            lastMeaningfulSeq = ++progressSeq
            lastSubstantiveTextSeq = lastMeaningfulSeq
            lastSubstantiveTextAtMs = Math.max(lastSubstantiveTextAtMs, now)
            classifiedAutoDeliverText = undefined
            staleClassification = undefined
          }
        }
        if (meaningful) {
          recordMeaningfulProgress(now, 'toolCallId' in update)
        }
        if (project && 'toolCallId' in update && update.status === 'completed') {
          const directory = collapser.toolIdentity(update.sessionId, update.toolCallId)?.workPath
          syncDirectory(directory ?? findTaskThread(db, task.sessionId)?.cwd ?? project.cwd)
        }
        traceWebTool(update)
        observeOperation(update, tools())
        if (interactive) { interactiveUpdate(update); return }
        if (stale()) {
          discardOutput()
          return
        }
        if (event.type === 'text') {
          if (previewSuppressed) return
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
        const { toolCallId, title } = request.toolCall
        const { kind: actualKind, presentation: permission } = collapser.classifyPermission(request)
        const identity = collapser.toolIdentity(request.sessionId, toolCallId)
        const { conflicted, trustedName, isVerifiedReadOnlyResearch, isDeferredSubagent } = classifyCall(
          toolCallId,
          identity,
          request.toolCall.name ?? undefined,
        )
        const allow = allowOnce(request.options)
        const beforeAllow = () => {
          const latestIdentity = collapser.toolIdentity(request.sessionId, toolCallId)
          const latest = classifyCall(toolCallId, latestIdentity, request.toolCall.name ?? undefined)
          const latestKind = collapser.toolKind(request.sessionId, toolCallId)
          const requiresReceipt = writeKinds.has(latestKind) || writeKinds.has(actualKind) || latest.isDeferredSubagent || latest.conflicted
          if (!requiresReceipt) return true
          const target = safeOperationTargetSummary(latestKind, latest.trustedName, latestIdentity?.subagentType, permission.targetSummary)
          const recorded = Boolean(operation(toolCallId, target, 'dispatched_unknown', {
            confirmObserved: reportedOperations.has(toolCallId),
            claimPermission: true,
          }))
          if (recorded) {
            reportedOperations.add(toolCallId)
            if (latest.isDeferredSubagent || latest.conflicted) {
              deferredSubagentReceipts.add(toolCallId)
              confirmedWriteSubagent.add(toolCallId)
              provisionalReceiptIds.delete(toolCallId)
            }
          }
          return recorded
        }
        if (!conflicted) {
          const governedName = governedToolName(trustedName, request.toolCall.rawInput ?? entryMcpInput(identity))
          if (allow && governedName && tools()?.governs(governedName)) return allow
          if (allow && trustedName && subagentTools.has(trustedName)) {
            if (trustedName === 'manage_subagents') return allow
            if (isVerifiedReadOnlyResearch) {
              reconcileReadOnlySubagent(toolCallId)
              if (!permissionSignal.aborted && !compact && activeExecution && !subagentCalls.has(toolCallId)) {
                subagentCalls.set(toolCallId, { state: 'launched', deadlineMs: nowFn() + extendedSilenceTimeoutMs })
              }
              return !permissionSignal.aborted ? allow : { outcome: 'cancelled' }
            }
            confirmedWriteSubagent.add(toolCallId)
            provisionalReceiptIds.delete(toolCallId)
            const recorded = beforeAllow()
            if (recorded && !permissionSignal.aborted && !compact && activeExecution && !subagentCalls.has(toolCallId)) {
              subagentCalls.set(toolCallId, { state: 'launched', deadlineMs: nowFn() + extendedSilenceTimeoutMs })
            }
            return recorded && !permissionSignal.aborted ? allow : { outcome: 'cancelled' }
          }
          if (allow) {
            const trustedSource = task.source === 'worker' || task.source === 'routine'
            const rawInput = request.toolCall.rawInput
            if (actualKind === 'read' || actualKind === 'search' || (trustedSource && (actualKind === 'fetch'
              || (actualKind === 'edit' && isReportEdit(request.toolCall, cwd, directory))))) return allow
            if (ctx.permissionChannel) {
              const decision = await screenPermissionRequest({
                tool: trustedName ?? title ?? identity?.title, kind: actualKind, title: title ?? identity?.title, rawInput, cwd,
                locations: request.toolCall.locations, target: identity?.workPath ?? permission.targetSummary,
              }, permissionSignal, ctx.permissionChannel, {
                role: 'micro', origin: 'router_intent', productSessionId: task.sessionId, turnId: task.id, turnGeneration: task.generation,
              })
              if (permissionSignal.aborted) return { outcome: 'cancelled' }
              const latestIdentity = collapser.toolIdentity(request.sessionId, toolCallId)
              const latest = classifyCall(toolCallId, latestIdentity, request.toolCall.name ?? undefined)
              if (decision === 'allow' && !latest.conflicted && !latest.isDeferredSubagent) {
                const recorded = beforeAllow()
                return recorded && !permissionSignal.aborted ? allow : { outcome: 'cancelled' }
              }
            } else {
              const sandboxCommand = trustedSource && nativeScoped && actualKind === 'execute' && trustedName === 'run_command'
                && isRecord(rawInput) && typeof rawInput.CommandLine === 'string' && (rawInput.BypassSandbox === undefined || rawInput.BypassSandbox === false)
              if (sandboxCommand || (project && trustedName && ['read_file', 'list_dir', 'grep_search', 'find_by_name', 'write_file', 'edit_file', 'run_command'].includes(trustedName))) return allow
            }
          }
        }
        const decision = await ctx.permissions.request(projectTurnV1(task), toolCallId, permission,
          permissionSignal, progress, { lifetimeMs: permissionLifetimeMs, beforeAllow })
        const latestIdentity = collapser.toolIdentity(request.sessionId, toolCallId)
        const latest = classifyCall(toolCallId, latestIdentity, request.toolCall.name ?? undefined)
        const selectedOption = decision.outcome === 'selected'
          ? permission.options.find((option) => option.optionId === decision.optionId)
          : undefined
        const approved = Boolean(!permissionSignal.aborted && selectedOption
          && (selectedOption.kind === 'allow_once' || selectedOption.kind === 'allow_always'))
        if (!compact && activeExecution && approved) {
          const approvedAtMs = nowFn()
          const entry = toolStates.get(toolCallId)
          if (entry?.state === 'active') {
            entry.lastProgressAtMs = Math.max(entry.lastProgressAtMs, approvedAtMs)
          }
        }
        const isSubagentCall = subagentCalls.has(toolCallId)
          || (!latest.conflicted && Boolean(latest.trustedName && deferredSubagentTools.has(latest.trustedName)))
        if (!compact && activeExecution && isSubagentCall) {
          const existing = subagentCalls.get(toolCallId)
          if (approved) {
            if (!existing || existing.state === 'launched') {
              subagentCalls.set(toolCallId, { state: 'launched', deadlineMs: nowFn() + extendedSilenceTimeoutMs })
            }
          } else if (!existing || existing.state === 'launched') {
            subagentCalls.set(toolCallId, { state: 'failed', deadlineMs: 0 })
            if (toolStates.has(toolCallId)) toolStates.set(toolCallId, { state: 'terminal' })
          }
        }
        return permissionSignal.aborted ? { outcome: 'cancelled' } : decision
      },
    }
  }
  return {
    chunks, opening, progress, handlers, interactive, settleDeferredSubagents, beginExecution, discardOutput,
    autoDeliverSnapshot: () => (stale() ? undefined : classifiedAutoDeliverText),
    suppressPreview() {
      previewSuppressed = true
      clearTimeout(previewTimer)
      previewTimer = undefined
    },
    async stop(quiescence?: Promise<unknown>) {
      clearTimeout(previewTimer)
      if (stale()) interactive?.discard()
      else interactive?.flush()
      progress.stop()
      try { await quiescence } finally { await cleanup() }
    },
  }
}

import { basename } from 'node:path'
import { addAbortListener } from 'node:events'
import { replyPreview } from '@hachimi/protocol'
import type { CardSource, MessageCard, MessageV2, PermissionRequest, TaskThreadCheckinCategory, TurnV2 } from '@hachimi/protocol'
import { limitBytesHeadTail } from '../db/context-text.ts'
import { readTransaction, type openDatabase } from '../db/database.ts'
import { memoryRevision, workerMemoryPrivacyRevision } from '../db/memory-items.ts'
import { hasExternalForget } from '../db/memory-privacy.ts'
import { findTask } from '../db/primary-tasks.ts'
import type { RouterOwner } from '../db/router-sessions.ts'
import { hasUnknownOperation } from '../db/steering.ts'
import {
  claimNextCoalescedSupervisorJob, commitPermissionNotice, commitSupervisorAutoReply, commitSupervisorCheckin, commitSupervisorNoop,
  commitSupervisorSilent, isThreadFreshForSupervisor, markThreadPermissionNoticesViewed, maxConsecutiveAutoReplies,
  readPermissionNoticeResolution, readTaskThreadDisplayRaw, resetRunningSupervisorJobs, resolveThreadCheckins,
  suppressPendingViewedJobs, validateSupervisorEvidenceIdsInTransaction, type SupervisorJobRow,
} from '../db/subsession-supervisor.ts'
import { findTaskThread, threadTranscript } from '../db/task-threads.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { collectAllowedAttachmentIds, resolveAllowedAttachments } from './attachment-resolution.ts'
import { createSafeRedactor, maxCardsPerTurn } from './card-normalization.ts'
import { contextEnvelope } from './context-envelope.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { RouterEventScope } from './router-tools.ts'

export type RouterEventRunner = (input: {
  owner: Extract<RouterOwner, { kind: 'event' }>
  envelopeText: string
  eventScope: RouterEventScope
  signal: AbortSignal
}) => Promise<{
  status: 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown' | 'router_vps_purging'
  text: string
  retryable?: boolean
}>

export type SubsessionSupervisorDeps = {
  db: ReturnType<typeof openDatabase>
  sessionId: string
  epoch?: string
  events: GatewayEvents
  shutdown: AbortSignal
  vault?: VaultStore
  credentials?: readonly string[]
  runRouterEvent?: (run: () => Promise<void>) => Promise<void>
  executeRouterEvent?: RouterEventRunner
  retryDelaysMs?: readonly number[]
  recordCatchup?: (note: string) => void
  onAdmittedAutoReply: (result: { turn: TurnV2; message: MessageV2 }) => void
  onPrimaryMessage: (message: MessageV2) => void
  onThreadPublished: (threadSessionId: string) => void
}

function clampText(text: string, max: number) {
  return text.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, '').trim()
}

function singleLineText(text: string) {
  return text.replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim()
}

function readThreadMessageAttachments(
  db: ReturnType<typeof openDatabase>,
  messageIds: readonly string[],
  redact: (text: string) => string,
) {
  const result = new Map<string, Array<{ id: string; name: string; mediaType: string }>>()
  if (messageIds.length === 0) return result
  const placeholders = messageIds.map(() => '?').join(', ')
  const rows = db.prepare(`SELECT id, attachments FROM messages WHERE id IN (${placeholders})`).all(...messageIds)
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.attachments !== 'string') continue
    try {
      const parsed: unknown = JSON.parse(row.attachments)
      if (!Array.isArray(parsed) || parsed.length === 0) continue
      const items = parsed.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return []
        const record = entry as Record<string, unknown>
        if (typeof record.id !== 'string' || typeof record.name !== 'string' || typeof record.mediaType !== 'string') return []
        const safeName = clampText(singleLineText(redact(record.name)), 160) || record.name
        return [{ id: record.id, name: safeName, mediaType: record.mediaType }]
      })
      if (items.length > 0) result.set(row.id, items)
    } catch {
      // Ignore malformed attachments JSON.
    }
  }
  return result
}

const defaultTransientRetryDelaysMs = [200, 500] as const
const maxTransientRetryBudgetMs = 15_000

function requeueRunningJob(db: ReturnType<typeof openDatabase>, sourceTurnId: string) {
  try {
    db.prepare(`
      UPDATE task_thread_supervisor_jobs
      SET status = 'pending', updated_at_ms = ?
      WHERE source_turn_id = ? AND status = 'running'
    `).run(Date.now(), sourceTurnId)
  } catch {
    // Database may already be closing during shutdown.
  }
}

export function defaultCheckinCategory(unknownOp: boolean, sourceStatus: SupervisorJobRow['sourceStatus']): TaskThreadCheckinCategory {
  return unknownOp || sourceStatus === 'failed' || sourceStatus === 'interrupted_unknown' ? 'blocker' : 'milestone'
}

export function createSubsessionSupervisor(deps: SubsessionSupervisorDeps) {
  const { db, sessionId, events } = deps
  const retryDelays = deps.retryDelaysMs ?? defaultTransientRetryDelaysMs
  const controller = new AbortController()
  const signal = AbortSignal.any([deps.shutdown, controller.signal])
  let running: Promise<void> | undefined
  let immediate: ReturnType<typeof setImmediate> | undefined
  let pendingWake = false
  let activeJob: { threadSessionId: string; viewed: boolean } | undefined
  const transientRetries = new Map<string, number>()
  const transientRetryStartedAt = new Map<string, number>()
  const retryNotBefore = new Map<string, number>()
  const retryTimers = new Set<ReturnType<typeof setTimeout>>()

  function clearRetryState(sourceTurnId: string) {
    transientRetries.delete(sourceTurnId)
    transientRetryStartedAt.delete(sourceTurnId)
    retryNotBefore.delete(sourceTurnId)
  }

  function deferredTurnIds(now: number): ReadonlySet<string> | undefined {
    if (retryNotBefore.size === 0) return undefined
    let excluded: Set<string> | undefined
    for (const [turnId, notBeforeMs] of retryNotBefore) {
      if (notBeforeMs <= now) retryNotBefore.delete(turnId)
      else (excluded ??= new Set()).add(turnId)
    }
    return excluded
  }

  function clearRetryTimers() {
    for (const timer of retryTimers) clearTimeout(timer)
    retryTimers.clear()
  }

  function scheduleWake(delayMs: number) {
    if (signal.aborted) return
    const timer = setTimeout(() => {
      retryTimers.delete(timer)
      wake()
    }, delayMs).unref()
    retryTimers.add(timer)
  }

  function scheduleDeferredWake(sourceTurnId: string, notBeforeMs: number) {
    if (signal.aborted) return
    const remaining = Math.max(0, notBeforeMs - Date.now())
    const timer = setTimeout(() => {
      retryTimers.delete(timer)
      if (signal.aborted) return
      const currentNotBefore = retryNotBefore.get(sourceTurnId)
      if (currentNotBefore !== undefined) {
        const left = currentNotBefore - Date.now()
        if (left > 0) {
          scheduleDeferredWake(sourceTurnId, currentNotBefore)
          return
        }
        retryNotBefore.delete(sourceTurnId)
      }
      wake()
    }, remaining).unref()
    retryTimers.add(timer)
  }

  function deferRetry(sourceTurnId: string, delayMs: number, now = Date.now()) {
    if (signal.aborted) return
    if (delayMs <= 0) {
      retryNotBefore.delete(sourceTurnId)
      scheduleWake(0)
      return
    }
    const notBeforeMs = now + delayMs
    retryNotBefore.set(sourceTurnId, notBeforeMs)
    scheduleDeferredWake(sourceTurnId, notBeforeMs)
  }

  resetRunningSupervisorJobs(db, Date.now())

  function wasViewed(job: SupervisorJobRow) {
    return (activeJob?.threadSessionId === job.threadSessionId && activeJob.viewed) || events.isViewingSession(job.threadSessionId)
  }

  const unsubscribeViewed = events.onSessionViewed((viewedSessionId) => {
    if (signal.aborted) return
    const now = Date.now()
    // An in-flight event owns a Router lease. Leave its DB status running until it returns.
    if (activeJob?.threadSessionId === viewedSessionId) activeJob.viewed = true
    for (const turnId of suppressPendingViewedJobs(db, viewedSessionId, now)) {
      clearRetryState(turnId)
      events.traceSupervision(viewedSessionId, turnId, { action: 'suppressed', reason: 'viewed_pending' })
    }
    const resolved = resolveThreadCheckins(db, viewedSessionId, 'viewed', now)
    const viewedNotices = markThreadPermissionNoticesViewed(db, viewedSessionId, now)
    if (resolved && viewedNotices && resolved.primarySessionId === viewedNotices.primarySessionId) {
      events.persistent({
        type: 'task_thread.checkin_resolved',
        primarySessionId: resolved.primarySessionId,
        threadSessionId: viewedSessionId,
        messageIds: [...new Set([...resolved.messageIds, ...viewedNotices.messageIds])].sort(),
        resolvedAtMs: now,
        resolvedReason: 'viewed',
      })
      return
    }
    if (resolved) events.persistent({ type: 'task_thread.checkin_resolved', ...resolved })
    if (viewedNotices) events.persistent({ type: 'task_thread.checkin_resolved', ...viewedNotices })
  })

  const abort = addAbortListener(signal, () => {
    clearImmediate(immediate)
    immediate = undefined
    clearRetryTimers()
  })

  function wake(settled?: TurnV2) {
    if (signal.aborted) return
    // Capture presence at delivery, before this job can wait behind another thread.
    if (settled && settled.sessionId !== sessionId && events.isViewingSession(settled.sessionId)) {
      if (commitSupervisorNoop(db, settled.id, 'suppressed', Date.now())) {
        events.traceSupervision(settled.sessionId, settled.id, { action: 'suppressed', reason: 'viewed_at_settlement' })
      }
    }
    if (running) {
      pendingWake = true
      return
    }
    if (immediate) return
    immediate = setImmediate(() => {
      immediate = undefined
      if (signal.aborted) return
      running = drain().finally(() => {
        running = undefined
        if (pendingWake && !signal.aborted) {
          pendingWake = false
          wake()
        }
      })
    })
  }

  function suppress(job: SupervisorJobRow, reason?: 'missing_thread' | 'error') {
    if (commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())) {
      events.traceSupervision(job.threadSessionId, job.sourceTurnId, {
        action: 'suppressed', reason: reason ?? (wasViewed(job) ? 'viewed_running' : 'stale'),
      })
    }
  }

  async function processJob(job: SupervisorJobRow) {
    if (signal.aborted) {
      requeueRunningJob(db, job.sourceTurnId)
      return
    }
    if (!isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId) || wasViewed(job)) {
      clearRetryState(job.sourceTurnId)
      suppress(job)
      return
    }

    const now = Date.now()
    const delay = events.viewReconnectDelay(job.threadSessionId, job.createdAtMs, now)
    if (delay > 0) {
      requeueRunningJob(db, job.sourceTurnId)
      events.traceSupervision(job.threadSessionId, job.sourceTurnId, { action: 'deferred', reason: 'reconnect', delayMs: delay })
      deferRetry(job.sourceTurnId, delay, now)
      return
    }
    const thread = findTaskThread(db, job.threadSessionId, job.primarySessionId)
    if (!thread) {
      clearRetryState(job.sourceTurnId)
      suppress(job, 'missing_thread')
      return
    }

    const { redact, isVaultLocked } = createSafeRedactor(deps.vault, deps.credentials)
    const sourceTurn = findTask(db, job.sourceTurnId)
    const unknownOp = Boolean(sourceTurn && hasUnknownOperation(db, sourceTurn))

    const countRow = db.prepare('SELECT consecutive_auto_replies, initial_brief FROM task_threads WHERE session_id = ?').get(job.threadSessionId)
    const consecutiveAutoReplies = Number(countRow?.consecutive_auto_replies ?? 0)
    const rawRows = threadTranscript(db, job.threadSessionId, 9, undefined, true)
    const hasMore = rawRows.length > 8
    const rows = hasMore ? rawRows.slice(rawRows.length - 8) : rawRows
    const oldestSeq = rows[0]?.seq ?? null
    const expectedPrivacyRevision = workerMemoryPrivacyRevision(db)
    const snapshotMemoryRevision = memoryRevision(db)

    function buildDefaultCardSource(): CardSource {
      const safeTitle = clampText(singleLineText(redact(thread!.title)), 160) || '子会话'
      const rawRepo = thread!.cwd ? (thread!.cwd === '/' ? '/' : (basename(thread!.cwd) || thread!.cwd)) : null
      const safeRepo = rawRepo ? (clampText(singleLineText(redact(rawRepo)), 160) || null) : null
      const safeBranch = thread!.branchLabel ? (clampText(singleLineText(redact(thread!.branchLabel)), 160) || null) : null
      return {
        kind: 'thread',
        sessionId: job.threadSessionId,
        title: safeTitle,
        repoName: safeRepo,
        branchLabel: safeBranch,
      }
    }

    function emitCheckin(
      plainText: string,
      category: TaskThreadCheckinCategory,
      summaryText?: string,
      cards: readonly MessageCard[] = [],
      evidenceIds?: readonly string[],
      reason: 'router' | 'fallback' = 'router',
    ) {
      if (signal.aborted) {
        requeueRunningJob(db, job.sourceTurnId)
        return false
      }
      if (wasViewed(job) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
        suppress(job)
        return false
      }
      const primaryWatermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
        .get(job.primarySessionId)?.seq ?? 0)
      const allowedAttachmentIds = collectAllowedAttachmentIds(db, {
        sessionId: job.primarySessionId,
        watermarkSeq: primaryWatermark,
        allowedThreadIds: new Set([job.threadSessionId]),
      })
      const resolved = resolveAllowedAttachments(db, redact(plainText).trim(), allowedAttachmentIds)
      const cleanText = resolved.text.trim()
      const cardFallbackTitle = cards.find((card) => card.title || card.body)?.title ?? cards.find((card) => card.body)?.body
      const cleanSummary = clampText(redact(summaryText ?? replyPreview(cleanText || cardFallbackTitle || '')), 160) || '子会话需要确认，请查看详情'
      const defaultSource = cards.length > 0 ? buildDefaultCardSource() : undefined
      const hydratedCards = defaultSource
        ? cards.map((card) => (card.source ? card : { ...card, source: defaultSource }))
        : []
      const res = commitSupervisorCheckin(db, {
        sourceTurnId: job.sourceTurnId,
        primarySessionId: job.primarySessionId,
        threadSessionId: job.threadSessionId,
        category,
        summary: cleanSummary,
        plainText: cleanText || cleanSummary,
        attachments: resolved.attachments,
        ...(hydratedCards.length > 0 && { cards: hydratedCards }),
        ...(evidenceIds?.length && { evidenceIds }),
        expectedPrivacyRevision,
        verifyPrivacy: () => !hasExternalForget(db, expectedPrivacyRevision, `supervisor:${job.sourceTurnId}`, snapshotMemoryRevision),
        now: Date.now(),
      })
      if (res && !res.suppressed && res.message) {
        events.traceSupervision(job.threadSessionId, job.sourceTurnId, { action: 'notified_user', reason, category })
        deps.onPrimaryMessage(res.message)
        if (res.superseded) events.persistent({ type: 'task_thread.checkin_resolved', ...res.superseded })
        if (res.staleCards?.length) {
          for (const update of res.staleCards) events.persistent({ type: 'message.cards_updated', ...update })
        }
        return true
      }
      return false
    }

    function buildFallbackBriefing() {
      const cleanTitle = clampText(redact(thread!.title), 160) || '子会话'
      const latestMsg = [...rows].reverse().find((m) => m.role === 'assistant') ?? rows.at(-1)
      const latestPreview = latestMsg ? limitBytesHeadTail(redact(latestMsg.text), 1200).trim() : ''
      const statusLine = unknownOp
        ? '存在结果待核对的外部操作，请进入子会话确认实际状态。'
        : job.sourceStatus === 'failed' || job.sourceStatus === 'interrupted_unknown'
          ? `执行异常结束${job.sourceReason ? `（${clampText(redact(job.sourceReason), 240)}）` : ''}，请查看处理。`
          : consecutiveAutoReplies >= maxConsecutiveAutoReplies
            ? `已连续自动推进 ${consecutiveAutoReplies} 轮，需要你亲自拍板下一步。`
            : '本轮已完成，请查看最新进展并确认下一步。'
      const text = latestPreview
        ? `子会话「${cleanTitle}」${statusLine}\n\n${latestPreview}`
        : `子会话「${cleanTitle}」${statusLine}`
      const category = defaultCheckinCategory(unknownOp, job.sourceStatus)
      const summary = clampText(replyPreview(latestPreview || statusLine), 160) || statusLine
      return { text, category, summary, cleanTitle }
    }

    const emitFallback = () => {
      const fb = buildFallbackBriefing()
      if (emitCheckin(fb.text, fb.category, fb.summary, [], undefined, 'fallback')) {
        deps.recordCatchup?.(`子会话「${fb.cleanTitle}」（${job.threadSessionId}）已由系统代发进展汇报：${clampText(fb.summary, 160)}`)
      }
    }

    if (!deps.executeRouterEvent) {
      emitFallback()
      return
    }

    const primaryWatermarkSeq = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
      .get(job.primarySessionId)?.seq ?? 0)
    const autoReplyAllowed = consecutiveAutoReplies < maxConsecutiveAutoReplies && !unknownOp && !isVaultLocked()
    const silentAllowed = job.sourceStatus === 'completed' && !unknownOp && consecutiveAutoReplies < maxConsecutiveAutoReplies
    const autoReplyDisallowedReason = unknownOp ? 'unknown_operation'
      : isVaultLocked() ? 'vault_locked'
      : consecutiveAutoReplies >= maxConsecutiveAutoReplies ? 'auto_reply_cap_reached'
      : null

    const envelope = contextEnvelope()
    const basePayload = {
      threadSessionId: job.threadSessionId,
      threadTitle: redact(thread.title),
      cwd: thread.cwd ? redact(thread.cwd) : null,
      branchLabel: thread.branchLabel ? redact(thread.branchLabel) : null,
      sourceTurnId: job.sourceTurnId,
      sourceStatus: job.sourceStatus,
      sourceReason: job.sourceReason ? redact(job.sourceReason) : null,
      initialBrief: typeof countRow?.initial_brief === 'string' ? limitBytesHeadTail(redact(countRow.initial_brief), 1024) : null,
      consecutiveAutoReplies,
      maxConsecutiveAutoReplies,
      autoReplyAllowed,
      silentAllowed,
      autoReplyDisallowedReason,
    }
    const maxPayloadBytes = 11 * 1024
    const messageAttachments = readThreadMessageAttachments(db, rows.map((entry) => entry.id), redact)
    const encodedMessages: Array<{
      seq: number
      role: string
      provenance: string
      text: string
      attachments?: Array<{ id: string; name: string; mediaType: string }>
    }> = []
    let truncatedOlder = hasMore
    for (let idx = rows.length - 1; idx >= 0; idx--) {
      const entry = rows[idx]!
      const isNewest = idx === rows.length - 1
      const entryAttachments = messageAttachments.get(entry.id)
      const item = {
        seq: entry.seq,
        role: entry.role,
        provenance: entry.provenance === 'auto_reply' ? '[主助理代回，非人类新指令]' : entry.provenance,
        text: limitBytesHeadTail(redact(entry.text), isNewest ? 4096 : 1200),
        ...(entryAttachments?.length ? { attachments: entryAttachments } : {}),
      }
      const candidate = {
        ...basePayload,
        oldestSeq: entry.seq,
        hasMore: truncatedOlder || idx > 0,
        messages: [item, ...encodedMessages],
      }
      if (!isNewest && Buffer.byteLength(JSON.stringify(candidate)) > maxPayloadBytes) {
        truncatedOlder = true
        break
      }
      encodedMessages.unshift(item)
    }
    const payload = {
      ...basePayload,
      oldestSeq: encodedMessages[0]?.seq ?? oldestSeq,
      hasMore: truncatedOlder,
      messages: encodedMessages,
    }
    const envelopeText = envelope(JSON.stringify(payload), 16 * 1024)

    const originMsgSeqRow = sourceTurn
      ? db.prepare('SELECT seq FROM messages WHERE id = ?').get(sourceTurn.userMessageId)
      : undefined
    const owner: Extract<RouterOwner, { kind: 'event' }> = {
      kind: 'event',
      routerId: job.primarySessionId,
      ownerTurnId: job.sourceTurnId,
      generation: sourceTurn?.generation ?? 1,
      epoch: deps.epoch ?? sourceTurn?.runEpoch ?? 'epoch',
      originMessageId: sourceTurn?.userMessageId ?? '',
      originSeq: typeof originMsgSeqRow?.seq === 'number' && originMsgSeqRow.seq > 0 ? originMsgSeqRow.seq : 1,
      jobTurnIds: [job.sourceTurnId],
    }

    let autoReplied = false
    let settledDecision:
      | { decision: 'silent'; summary?: string }
      | { decision: 'notify_milestone' | 'ask_user'; category: TaskThreadCheckinCategory; summary?: string; missingInfo?: string; evidenceIds?: string[] }
      | undefined
    let collectedCards: MessageCard[] = []
    let routerOutcome: Awaited<ReturnType<RouterEventRunner>> | undefined

    const eventScope: RouterEventScope = {
      allowedThreadIds: new Set([job.threadSessionId]),
      redact,
      resetCards() {
        collectedCards = []
      },
      onCard(card) {
        if (autoReplied || settledDecision?.decision === 'silent') return false
        if (collectedCards.length >= maxCardsPerTurn) return false
        collectedCards.push(card)
        return true
      },
      onAutoReply(args) {
        if (autoReplied || settledDecision) {
          return { ok: false, error: '本轮已提交子会话决策，请勿重复调用' }
        }
        if (wasViewed(job) || !isThreadFreshForSupervisor(db, args.sessionId, job.sourceTurnId)) {
          return { ok: false, error: '子会话已失效或用户正在查看，无法代回' }
        }
        if (unknownOp) return { ok: false, error: '上一轮存在待核对外部操作，禁止自动代回，请直接向用户汇报' }
        if (isVaultLocked()) return { ok: false, error: '保险库已锁定，禁止自动代回，请直接向用户汇报' }
        const cleanReply = clampText(redact(args.message), 1200)
        if (!cleanReply) return { ok: false, error: '代回内容为空' }
        const cleanReason = clampText(redact(args.reason ?? '主助理依据既有上下文自动代回'), 240) || '主助理依据既有上下文自动代回'
        if (isVaultLocked()) return { ok: false, error: '保险库已锁定，禁止自动代回，请直接向用户汇报' }
        const committed = commitSupervisorAutoReply(db, {
          sourceTurnId: job.sourceTurnId,
          primarySessionId: job.primarySessionId,
          threadSessionId: args.sessionId,
          replyText: cleanReply,
          reason: cleanReason,
          expectedPrivacyRevision,
          evidenceIds: args.evidenceIds,
          primaryWatermarkSeq,
          memoryRevision: snapshotMemoryRevision,
          vaultReady: !isVaultLocked(),
          maxConsecutiveAutoReplies,
          now: Date.now(),
        })
        if (!committed || committed.declined) {
          if (committed && 'invalidEvidenceIds' in committed && committed.invalidEvidenceIds?.length) {
            return { ok: false, error: '引用的依据不存在、不可见或已被遗忘/撤销，无法据此自动代回' }
          }
          return { ok: false, error: '已达到连续代回上限或上下文状态已变更，请直接向用户汇报' }
        }
        autoReplied = true
        events.traceSupervision(job.threadSessionId, job.sourceTurnId, { action: 'auto_replied' })
        if (committed.resolvedCheckins) {
          events.persistent({ type: 'task_thread.checkin_resolved', ...committed.resolvedCheckins })
        }
        if (committed.staleCards?.length) {
          for (const update of committed.staleCards) events.persistent({ type: 'message.cards_updated', ...update })
        }
        deps.onThreadPublished(args.sessionId)
        deps.onAdmittedAutoReply({ turn: committed.turn, message: committed.message })
        return {
          ok: true,
          sessionId: args.sessionId,
          turnId: committed.turn.id,
          messageId: committed.message.id,
          status: 'auto_replied' as const,
        }
      },
      onSettleCheckin(args) {
        if (autoReplied || settledDecision) {
          return { ok: false, error: '本轮已提交子会话决策，请勿重复调用' }
        }
        if (wasViewed(job) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
          return { ok: false, error: '子会话已失效或用户正在查看，无法提交汇报决策' }
        }
        const cleanSummary = args.summary ? clampText(redact(args.summary), 4000) || undefined : undefined
        const cleanMissingInfo = args.missingInfo ? clampText(redact(args.missingInfo), 1000) || undefined : undefined
        if (args.decision === 'silent') {
          const result = commitSupervisorSilent(db, {
            sourceTurnId: job.sourceTurnId,
            primarySessionId: job.primarySessionId,
            threadSessionId: job.threadSessionId,
            expectedPrivacyRevision,
            evidenceIds: args.evidenceIds,
            primaryWatermarkSeq,
            memoryRevision: snapshotMemoryRevision,
            vaultReady: !isVaultLocked(),
            maxConsecutiveAutoReplies,
            now: Date.now(),
          })
          if (!result.committed) {
            if (result.reason === 'invalid_evidence') {
              return { ok: false, error: '引用的依据不存在、不可见或已被遗忘/撤销，无法静默结算' }
            }
            if (result.reason === 'source_not_completed' || result.reason === 'unknown_operation' || result.reason === 'auto_reply_cap_reached') {
              return { ok: false, error: '当前子会话存在异常、待核对外部操作或已达连续代回上限，禁止静默结算，请改用 ask_user 或 notify_milestone 向用户汇报' }
            }
            return { ok: false, error: '子会话状态或隐私上下文已变更，无法静默结算' }
          }
          collectedCards = []
          events.traceSupervision(job.threadSessionId, job.sourceTurnId, { action: 'silent' })
          settledDecision = { decision: 'silent', summary: cleanSummary }
          const shortTitle = clampText(singleLineText(redact(thread.title)), 80) || '子会话'
          const shortSummary = cleanSummary ? clampText(singleLineText(cleanSummary), 160) : undefined
          deps.recordCatchup?.(
            shortSummary
              ? `子会话「${shortTitle}」（${job.threadSessionId}）已完成且静默结算（未推送用户）：${shortSummary}`
              : `子会话「${shortTitle}」（${job.threadSessionId}）已完成且静默结算（未推送用户）。`,
          )
          return { ok: true, decision: 'silent' as const, status: 'silent' as const }
        }
        if (args.evidenceIds?.length) {
          const evidenceCheck = readTransaction(db, () => validateSupervisorEvidenceIdsInTransaction(db, {
            primarySessionId: job.primarySessionId,
            threadSessionId: job.threadSessionId,
            primaryWatermarkSeq,
            memoryRevision: snapshotMemoryRevision,
            evidenceIds: args.evidenceIds!,
            vaultReady: !isVaultLocked(),
            now: Date.now(),
          }))
          if (!evidenceCheck.ok) {
            return { ok: false, error: '引用的依据不存在、不可见或已被遗忘/撤销' }
          }
        }
        const category: TaskThreadCheckinCategory = unknownOp || job.sourceStatus !== 'completed'
          ? 'blocker'
          : args.decision === 'notify_milestone'
            ? 'milestone'
            : (args.kind && args.kind !== 'milestone' ? args.kind : 'question')
        settledDecision = {
          decision: args.decision,
          category,
          summary: cleanSummary,
          missingInfo: cleanMissingInfo,
          ...(args.evidenceIds?.length && { evidenceIds: [...new Set(args.evidenceIds.map((id) => id.trim()).filter(Boolean))] }),
        }
        return {
          ok: true,
          decision: args.decision,
          kind: category,
          status: 'recorded' as const,
        }
      },
    }

    const execute = async () => {
      if (signal.aborted) return
      if (wasViewed(job) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
        return
      }
      routerOutcome = await deps.executeRouterEvent!({
        owner,
        envelopeText,
        eventScope,
        signal,
      })
    }

    if (deps.runRouterEvent) await deps.runRouterEvent(execute)
    else await execute()

    if (settledDecision?.decision === 'silent') {
      clearRetryState(job.sourceTurnId)
      return
    }
    if ((signal.aborted || routerOutcome?.status === 'cancelled') && !wasViewed(job)) {
      requeueRunningJob(db, job.sourceTurnId)
      if (!signal.aborted) deferRetry(job.sourceTurnId, 250)
      return
    }
    if (autoReplied) {
      clearRetryState(job.sourceTurnId)
      if (routerOutcome?.text.trim()) {
        deps.recordCatchup?.(`子会话「${clampText(redact(thread.title), 80)}」（${job.threadSessionId}）已自动代回，伴随的面向用户草稿未展示给用户。`)
      }
      return
    }
    if (wasViewed(job) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
      clearRetryState(job.sourceTurnId)
      suppress(job)
      if (routerOutcome?.text.trim()) {
        deps.recordCatchup?.(`子会话「${clampText(redact(thread.title), 80)}」（${job.threadSessionId}）汇报因用户已查看或状态变更未展示给用户。`)
      }
      return
    }
    if (routerOutcome?.status === 'completed' && (settledDecision || routerOutcome.text.trim() || collectedCards.length > 0)) {
      clearRetryState(job.sourceTurnId)
      const prose = routerOutcome.text.trim()
      if (settledDecision) {
        const missingSuffix = settledDecision.missingInfo && !settledDecision.summary?.includes(settledDecision.missingInfo)
          ? `待确认信息：${settledDecision.missingInfo}`
          : undefined
        const structuredBody = [settledDecision.summary, missingSuffix].filter(Boolean).join('\n\n')
        const text = prose || structuredBody || buildFallbackBriefing().text
        const summaryText = settledDecision.summary ? clampText(settledDecision.summary, 160) : undefined
        emitCheckin(text, settledDecision.category, summaryText, collectedCards, settledDecision.evidenceIds)
        return
      }
      const category = defaultCheckinCategory(unknownOp, job.sourceStatus)
      emitCheckin(prose, category, undefined, collectedCards)
      return
    }
    const canRetryTransient = routerOutcome?.retryable === true
      && (routerOutcome.status === 'failed' || routerOutcome.status === 'interrupted_unknown')
    if (canRetryTransient) {
      const now = Date.now()
      const attempts = transientRetries.get(job.sourceTurnId) ?? 0
      const firstFailureAt = transientRetryStartedAt.get(job.sourceTurnId) ?? now
      const delayMs = retryDelays[attempts]
      if (delayMs !== undefined && (now - firstFailureAt) + delayMs <= maxTransientRetryBudgetMs) {
        transientRetries.set(job.sourceTurnId, attempts + 1)
        transientRetryStartedAt.set(job.sourceTurnId, firstFailureAt)
        requeueRunningJob(db, job.sourceTurnId)
        events.traceSupervision(job.threadSessionId, job.sourceTurnId, { action: 'deferred', reason: 'router_retry', delayMs })
        deferRetry(job.sourceTurnId, delayMs, now)
        return
      }
    }
    clearRetryState(job.sourceTurnId)
    emitFallback()
  }

  async function drain() {
    while (!signal.aborted) {
      const now = Date.now()
      const claimed = claimNextCoalescedSupervisorJob(db, sessionId, now, deferredTurnIds(now))
      if (!claimed) return
      const { job } = claimed
      for (const turnId of claimed.coalescedTurnIds) {
        clearRetryState(turnId)
        events.traceSupervision(job.threadSessionId, turnId, { action: 'suppressed', reason: 'coalesced' })
      }
      events.traceSupervision(job.threadSessionId, job.sourceTurnId, { action: 'claimed' })
      activeJob = { threadSessionId: job.threadSessionId, viewed: false }
      try {
        await processJob(job)
      } catch {
        clearRetryState(job.sourceTurnId)
        if (signal.aborted && !wasViewed(job)) {
          requeueRunningJob(db, job.sourceTurnId)
          return
        }
        if (wasViewed(job) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
          suppress(job)
          continue
        }
        try {
          const thread = findTaskThread(db, job.threadSessionId, job.primarySessionId)
          const { redact } = createSafeRedactor(deps.vault, deps.credentials)
          const cleanTitle = clampText(redact(thread?.title ?? '子会话'), 160) || '子会话'
          const statusLine = job.sourceStatus === 'failed' || job.sourceStatus === 'interrupted_unknown'
            ? `执行异常结束${job.sourceReason ? `（${clampText(redact(job.sourceReason), 240)}）` : ''}，请查看详情。`
            : '本轮已完成，请进入子会话查看详情。'
          const plainText = `子会话「${cleanTitle}」${statusLine}`
          const category = defaultCheckinCategory(false, job.sourceStatus)
          const res = commitSupervisorCheckin(db, {
            sourceTurnId: job.sourceTurnId,
            primarySessionId: job.primarySessionId,
            threadSessionId: job.threadSessionId,
            category,
            summary: clampText(replyPreview(statusLine), 160) || statusLine,
            plainText,
            now: Date.now(),
          })
          if (res && !res.suppressed && res.message) {
            events.traceSupervision(job.threadSessionId, job.sourceTurnId, { action: 'notified_user', reason: 'exception', category })
            deps.onPrimaryMessage(res.message)
            if (res.superseded) events.persistent({ type: 'task_thread.checkin_resolved', ...res.superseded })
            deps.recordCatchup?.(`子会话「${cleanTitle}」（${job.threadSessionId}）已由系统代发异常汇报。`)
          }
        } catch {
          suppress(job, 'error')
        }
      } finally {
        activeJob = undefined
      }
    }
  }

  function permissionChanged(permission: PermissionRequest) {
    if (signal.aborted) return
    const thread = readTaskThreadDisplayRaw(db, permission.sessionId, sessionId)
    if (!thread) return
    if (permission.status === 'pending') {
      const { redact } = createSafeRedactor(deps.vault, deps.credentials)
      const safeAction = clampText(singleLineText(redact(permission.action ?? '')), 120) || '操作确认'
      const safeTitle = clampText(singleLineText(redact(thread.title)), 160) || '子会话'
      const shortTitle = clampText(safeTitle, 80) || '子会话'
      const rawRepo = thread.cwd ? (thread.cwd === '/' ? '/' : (basename(thread.cwd) || thread.cwd)) : null
      const safeRepo = rawRepo ? (clampText(singleLineText(redact(rawRepo)), 160) || null) : null
      const safeBranch = thread.branchLabel ? (clampText(singleLineText(redact(thread.branchLabel)), 160) || null) : null
      const summary = clampText(`需要操作确认：${safeAction}`, 160) || '需要操作确认'
      const plainText = `子会话「${shortTitle}」正在等待你的操作确认（${safeAction}），请进入子会话查看并确认。`
      const now = Date.now()
      const viewedAtMs = events.isViewingSession(permission.sessionId) ? now : null
      const res = commitPermissionNotice(db, {
        permissionId: permission.id,
        primarySessionId: sessionId,
        threadSessionId: permission.sessionId,
        threadTitle: safeTitle,
        repoName: safeRepo,
        branchLabel: safeBranch,
        summary,
        plainText,
        viewedAtMs,
        now,
      })
      if (res?.message) {
        deps.onPrimaryMessage(res.message)
        deps.recordCatchup?.(`子会话「${shortTitle}」（${permission.sessionId}）曾触发待确认操作（${safeAction}），系统已向主对话发送提醒卡片。`)
      }
      return
    }
    const resolved = readPermissionNoticeResolution(db, permission.id, Date.now())
    if (resolved) {
      events.persistent({ type: 'task_thread.checkin_resolved', ...resolved })
      const outcomeLabel = resolved.resolvedReason === 'replied' ? '已处理' : '已取消或超时'
      deps.recordCatchup?.(`子会话（${permission.sessionId}）先前的待确认操作${outcomeLabel}，主对话提醒卡片已同步更新。`)
    }
  }

  return {
    wake,
    permissionChanged,
    async close() {
      controller.abort()
      abort[Symbol.dispose]()
      unsubscribeViewed()
      clearImmediate(immediate)
      immediate = undefined
      clearRetryTimers()
      transientRetries.clear()
      transientRetryStartedAt.clear()
      retryNotBefore.clear()
      await running
    },
  }
}

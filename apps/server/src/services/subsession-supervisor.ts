import { addAbortListener } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { MessageV2, TaskThreadCheckinCategory, TurnV2 } from '@hachimi/protocol'
import { parseModelJson } from '../acp/model-json.ts'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'
import { limitBytes } from '../db/context-text.ts'
import type { openDatabase } from '../db/database.ts'
import { memoryRevision, workerMemoryAt, workerMemoryPrivacyRevision } from '../db/memory-items.ts'
import { findTask } from '../db/primary-tasks.ts'
import { hasUnknownOperation } from '../db/steering.ts'
import {
  claimNextSupervisorJob, commitSupervisorAutoReply, commitSupervisorCheckin, commitSupervisorNoop,
  isThreadFreshForSupervisor, readRecentPrimaryExchanges, resetRunningSupervisorJobs, resolveThreadCheckins,
  type SupervisorJobRow,
} from '../db/subsession-supervisor.ts'
import { findTaskThread, threadTranscript } from '../db/task-threads.ts'
import { routerSeedMemory } from '../router-seed-memory.ts'
import { memorySnapshot, userFactEnvelope } from '../memory-format.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { withRedactor } from './connector-redaction.ts'
import { contextEnvelope } from './context-envelope.ts'
import type { GatewayEvents } from './gateway-events.ts'

const triageSchema = z.strictObject({
  route: z.enum(['silent', 'auto_reply_candidate', 'notify_user']),
  category: z.enum(['none', 'question', 'decision', 'blocker', 'milestone']),
  summary: z.string().trim().min(1).max(160),
  reason: z.string().trim().min(1).max(240),
})

const replyDraftSchema = z.strictObject({
  decision: z.enum(['reply', 'escalate']),
  replyText: z.string().trim().min(1).max(1200).optional(),
  cardSummary: z.string().trim().min(1).max(160).optional(),
  reason: z.string().trim().min(1).max(240),
})

const categoryLabels: Record<TaskThreadCheckinCategory, string> = {
  blocker: '阻塞需处理',
  decision: '待你拍板',
  question: '待你回答',
  milestone: '阶段成果待验收',
}

export type SubsessionSupervisorDeps = {
  db: ReturnType<typeof openDatabase>
  sessionId: string
  events: GatewayEvents
  shutdown: AbortSignal
  channel?: Pick<ModelTierChannel, 'inferResult' | 'available'>
  vault?: VaultStore
  credentials?: readonly string[]
  onAdmittedAutoReply: (result: { turn: TurnV2; message: MessageV2 }) => void
  onPrimaryMessage: (message: MessageV2) => void
  onThreadPublished: (threadSessionId: string) => void
}

function clampText(text: string, max: number) {
  return text.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, '').trim()
}

function createRedactor(vault?: VaultStore, credentials?: readonly string[]) {
  let vaultLocked = vault?.status().status === 'locked'
  function fallback(text: string) {
    const raw = (credentials ?? []).flatMap((value) => [value, /^Bearer (.+)$/iu.exec(value)?.[1] ?? '']).filter(Boolean)
    const secrets = [...new Set(raw.flatMap((value) => [value, encodeURIComponent(value)]))]
      .sort((a, b) => b.length - a.length)
    for (const secret of secrets) text = text.replaceAll(secret, '[已隐藏]')
    return text
      .replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/=-]+/giu, '[已隐藏]')
      .replace(/\bhch_dev_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu, '[已隐藏]')
  }
  function redact(text: string) {
    if (!vault || vaultLocked) return fallback(text)
    try {
      return withRedactor(vault, (r) => r(text), { allowUnconfigured: true, credentials })
    } catch {
      vaultLocked = true
      return fallback(text)
    }
  }
  return {
    redact,
    isVaultLocked: () => vaultLocked,
  }
}

async function inferWithPreemptRetry(
  channel: Pick<ModelTierChannel, 'inferResult' | 'available'>,
  tier: 'hydrogen' | 'neon',
  prompt: string,
  signal: AbortSignal,
  usage: { role: 'micro'; origin: 'subsession_triage' | 'subsession_reply'; productSessionId: string; turnId: string },
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal.aborted) return { outcome: 'preempted' } as const
    const res = await channel.inferResult(tier, prompt, signal, usage, 'background')
    if (res.outcome !== 'preempted' || signal.aborted || attempt === 1) return res
    try {
      await delay(2000, undefined, { signal, ref: false })
    } catch {
      return { outcome: 'preempted' } as const
    }
  }
  return { outcome: 'preempted' } as const
}

function requeueOnShutdown(db: ReturnType<typeof openDatabase>, sourceTurnId: string) {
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

export function createSubsessionSupervisor(deps: SubsessionSupervisorDeps) {
  const { db, sessionId, events } = deps
  const controller = new AbortController()
  const signal = AbortSignal.any([deps.shutdown, controller.signal])
  let running: Promise<void> | undefined
  let immediate: ReturnType<typeof setImmediate> | undefined
  let pendingWake = false

  resetRunningSupervisorJobs(db, Date.now())

  const unsubscribeViewed = events.onSessionViewed((viewedSessionId) => {
    if (signal.aborted) return
    const resolved = resolveThreadCheckins(db, viewedSessionId, 'viewed', Date.now())
    if (resolved) events.persistent({ type: 'task_thread.checkin_resolved', ...resolved })
  })

  const abort = addAbortListener(signal, () => {
    clearImmediate(immediate)
    immediate = undefined
  })

  function wake() {
    if (signal.aborted) return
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

  async function processJob(job: SupervisorJobRow) {
    if (signal.aborted) {
      requeueOnShutdown(db, job.sourceTurnId)
      return
    }
    if (!isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId) || events.isViewingSession(job.threadSessionId)) {
      commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
      return
    }

    const thread = findTaskThread(db, job.threadSessionId, job.primarySessionId)
    if (!thread) {
      commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
      return
    }

    const { redact, isVaultLocked } = createRedactor(deps.vault, deps.credentials)

    function emitNotifyUser(category: TaskThreadCheckinCategory, rawSummary: string) {
      if (signal.aborted) {
        requeueOnShutdown(db, job.sourceTurnId)
        return
      }
      if (events.isViewingSession(job.threadSessionId) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
        commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
        return
      }
      const cleanSummary = clampText(redact(rawSummary), 160) || '子会话需要确认，请查看详情'
      const cleanTitle = clampText(redact(thread!.title), 160) || '子会话'
      const plainText = `「${cleanTitle}」${categoryLabels[category]}：${cleanSummary}`
      const res = commitSupervisorCheckin(db, {
        sourceTurnId: job.sourceTurnId,
        primarySessionId: job.primarySessionId,
        threadSessionId: job.threadSessionId,
        category,
        summary: cleanSummary,
        plainText,
        now: Date.now(),
      })
      if (res && !res.suppressed && res.message) {
        deps.onPrimaryMessage(res.message)
        if (res.superseded) events.persistent({ type: 'task_thread.checkin_resolved', ...res.superseded })
      }
    }

    const sourceTurn = findTask(db, job.sourceTurnId)
    if (sourceTurn && hasUnknownOperation(db, sourceTurn)) {
      emitNotifyUser('blocker', '上一轮存在待核对的外部操作结果，请查看确认')
      return
    }

    function fallbackStage1() {
      if (signal.aborted) {
        requeueOnShutdown(db, job.sourceTurnId)
        return
      }
      if (job.sourceStatus === 'failed' || job.sourceStatus === 'interrupted_unknown') {
        emitNotifyUser('blocker', job.sourceReason || '子会话执行异常，请查看详情')
        return
      }
      if (events.isViewingSession(job.threadSessionId) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
        commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
        return
      }
      commitSupervisorNoop(db, job.sourceTurnId, 'silent', Date.now())
    }

    if (!deps.channel?.available()) {
      fallbackStage1()
      return
    }

    const countRow = db.prepare('SELECT consecutive_auto_replies, initial_brief FROM task_threads WHERE session_id = ?').get(job.threadSessionId)
    const consecutiveAutoReplies = Number(countRow?.consecutive_auto_replies ?? 0)
    const transcript = threadTranscript(db, job.threadSessionId, 8)
    const envelope = contextEnvelope()

    const stage1Payload = {
      thread: {
        title: redact(thread.title),
        cwd: thread.cwd ? redact(thread.cwd) : null,
        branchLabel: thread.branchLabel ? redact(thread.branchLabel) : null,
        consecutiveAutoReplies,
        sourceStatus: job.sourceStatus,
        sourceReason: job.sourceReason ? redact(job.sourceReason) : null,
      },
      transcriptTail: transcript.map((entry) => ({
        seq: entry.seq,
        role: entry.role,
        provenance: entry.provenance === 'auto_reply' ? '[主助理代回，非人类新指令]' : entry.provenance,
        text: limitBytes(redact(entry.text), 1200),
      })),
    }

    const stage1Prompt = [
      'SUBSESSION_SUPERVISOR_TRIAGE',
      '你是子会话轮次结束主助理监督分诊器。根据不可信上下文中的子会话最近输出，决定后续动作。',
      '规则：',
      '1. 若子会话完成中间普通进展且无需用户介入或验收，输出 route="silent", category="none"。',
      '2. 若子会话向用户提问、等待确认或需要方案拍板，且可能可由用户既定记忆或主会话上下文直接代回，输出 route="auto_reply_candidate" 与 category="question" 或 "decision"；否则输出 route="notify_user"。',
      '3. 若子会话出现阻塞报错/缺授权（blocker）、需要人类拍板（decision）、提问（question）或已完成阶段性实质交付等待用户验收（milestone），输出 route="notify_user"。',
      '4. 仅输出严格 JSON：{"route":"silent|auto_reply_candidate|notify_user","category":"none|question|decision|blocker|milestone","summary":"<=160字中文摘要","reason":"<=240字原因"}。',
      envelope(JSON.stringify(stage1Payload), 8 * 1024),
    ].join('\n')

    const stage1 = await inferWithPreemptRetry(deps.channel, 'hydrogen', stage1Prompt, signal, {
      role: 'micro',
      origin: 'subsession_triage',
      productSessionId: job.threadSessionId,
      turnId: job.sourceTurnId,
    })

    if (signal.aborted) {
      requeueOnShutdown(db, job.sourceTurnId)
      return
    }
    if (stage1.outcome !== 'ok') {
      fallbackStage1()
      return
    }

    const parsedTriage = triageSchema.safeParse(parseModelJson(stage1.text))
    if (!parsedTriage.success) {
      fallbackStage1()
      return
    }

    let { route, category } = parsedTriage.data
    const summary = clampText(redact(parsedTriage.data.summary), 160) || '子会话需要确认，请查看详情'
    if (route === 'auto_reply_candidate' && category !== 'question' && category !== 'decision') {
      route = 'notify_user'
    }
    if (route === 'notify_user' && category === 'none') {
      category = (job.sourceStatus === 'failed' || job.sourceStatus === 'interrupted_unknown') ? 'blocker' : 'milestone'
    }

    if (signal.aborted) {
      requeueOnShutdown(db, job.sourceTurnId)
      return
    }
    if (events.isViewingSession(job.threadSessionId) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
      commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
      return
    }

    if (route === 'silent') {
      commitSupervisorNoop(db, job.sourceTurnId, 'silent', Date.now())
      return
    }

    if (route === 'notify_user') {
      emitNotifyUser(category === 'none' ? 'milestone' : category, summary)
      return
    }

    if (consecutiveAutoReplies >= 2 || isVaultLocked()) {
      emitNotifyUser(category === 'none' ? 'decision' : category, summary)
      return
    }

    const expectedPrivacyRevision = workerMemoryPrivacyRevision(db)
    const memRev = memoryRevision(db)
    const memory = workerMemoryAt(db, memRev).map(fact => ({
      ...fact, factKey: redact(fact.factKey), content: redact(fact.content),
    }))
    const seed = routerSeedMemory(memory)
    const userMemory = userFactEnvelope(memorySnapshot(seed.memory, seed.budgets))
    const exchanges = readRecentPrimaryExchanges(db, job.primarySessionId, 6)

    const stage2Payload = {
      triageSummary: summary,
      triageCategory: category,
      recentPrimaryExchanges: exchanges.map((exchange) => ({
        userText: limitBytes(redact(exchange.userText), 1024),
        assistantText: limitBytes(redact(exchange.assistantText), 1024),
      })),
      threadInitialBrief: typeof countRow?.initial_brief === 'string' ? redact(countRow.initial_brief) : null,
      threadTranscript: transcript.map((entry) => ({
        seq: entry.seq,
        role: entry.role,
        provenance: entry.provenance === 'auto_reply' ? '[主助理代回，非人类新指令]' : entry.provenance,
        text: limitBytes(redact(entry.text), 1200),
      })),
    }

    if (isVaultLocked()) {
      emitNotifyUser(category === 'none' ? 'decision' : category, summary)
      return
    }

    const stage2Prompt = [
      'SUBSESSION_SUPERVISOR_REPLY',
      '你是主助理代回决策器。子会话正在等待回应，请严格核对下方已脱敏的 userMemory（仅限完整事实）、recentPrimaryExchanges 与子会话上下文。',
      '规则：',
      '1. 仅当上述明确依据已直接给出答案时，才可返回 decision="reply" 与简洁清晰的 replyText（<=1200字）。',
      '2. 禁止猜测偏好、禁止越权做架构或需求边界拍板、禁止授权不可逆外部写操作或凭据输入；有丝毫不确定性必须返回 decision="escalate"。',
      '3. 仅输出严格 JSON：{"decision":"reply|escalate","replyText":"仅reply时提供","cardSummary":"可选<=160字卡片摘要","reason":"<=240字依据说明"}。',
      userMemory,
      envelope(JSON.stringify(stage2Payload), 18 * 1024 - Buffer.byteLength(userMemory) - 1),
    ].join('\n')

    const stage2 = await inferWithPreemptRetry(deps.channel, 'neon', stage2Prompt, signal, {
      role: 'micro',
      origin: 'subsession_reply',
      productSessionId: job.threadSessionId,
      turnId: job.sourceTurnId,
    })

    if (signal.aborted) {
      requeueOnShutdown(db, job.sourceTurnId)
      return
    }

    const parsedDraft = stage2.outcome === 'ok'
      ? replyDraftSchema.safeParse(parseModelJson(stage2.text))
      : undefined

    if (parsedDraft?.success && parsedDraft.data.decision === 'reply' && parsedDraft.data.replyText) {
      if (events.isViewingSession(job.threadSessionId) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
        commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
        return
      }
      const cleanReply = clampText(redact(parsedDraft.data.replyText), 1200)
      const cleanReason = clampText(redact(parsedDraft.data.reason), 240) || '依据用户记录偏好代回'
      if (cleanReply) {
        const committed = commitSupervisorAutoReply(db, {
          sourceTurnId: job.sourceTurnId,
          primarySessionId: job.primarySessionId,
          threadSessionId: job.threadSessionId,
          replyText: cleanReply,
          reason: cleanReason,
          expectedPrivacyRevision,
          now: Date.now(),
        })
        if (committed && !committed.declined) {
          if (committed.resolvedCheckins) {
            events.persistent({ type: 'task_thread.checkin_resolved', ...committed.resolvedCheckins })
          }
          deps.onThreadPublished(job.threadSessionId)
          deps.onAdmittedAutoReply({ turn: committed.turn, message: committed.message })
          return
        }
        if (committed?.declined) {
          if (events.isViewingSession(job.threadSessionId) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
            commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
            return
          }
        }
      }
    }

    const escalateSummary = parsedDraft?.success && parsedDraft.data.cardSummary
      ? parsedDraft.data.cardSummary
      : summary
    emitNotifyUser(category === 'none' ? 'decision' : category, escalateSummary)
  }

  async function drain() {
    while (!signal.aborted) {
      const job = claimNextSupervisorJob(db, sessionId, Date.now())
      if (!job) return
      try {
        await processJob(job)
      } catch {
        if (signal.aborted) {
          requeueOnShutdown(db, job.sourceTurnId)
          return
        }
        if (events.isViewingSession(job.threadSessionId) || !isThreadFreshForSupervisor(db, job.threadSessionId, job.sourceTurnId)) {
          commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
          continue
        }
        if (job.sourceStatus === 'failed' || job.sourceStatus === 'interrupted_unknown') {
          try {
            const thread = findTaskThread(db, job.threadSessionId, job.primarySessionId)
            const { redact } = createRedactor(deps.vault, deps.credentials)
            const cleanSummary = clampText(redact(job.sourceReason || '子会话执行异常，请查看详情'), 160) || '子会话执行异常，请查看详情'
            const cleanTitle = clampText(redact(thread?.title ?? '子会话'), 160) || '子会话'
            const res = commitSupervisorCheckin(db, {
              sourceTurnId: job.sourceTurnId,
              primarySessionId: job.primarySessionId,
              threadSessionId: job.threadSessionId,
              category: 'blocker',
              summary: cleanSummary,
              plainText: `「${cleanTitle}」${categoryLabels.blocker}：${cleanSummary}`,
              now: Date.now(),
            })
            if (res && !res.suppressed && res.message) {
              deps.onPrimaryMessage(res.message)
              if (res.superseded) events.persistent({ type: 'task_thread.checkin_resolved', ...res.superseded })
            }
          } catch {
            commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
          }
        } else {
          commitSupervisorNoop(db, job.sourceTurnId, 'suppressed', Date.now())
        }
      }
    }
  }

  return {
    wake,
    async close() {
      controller.abort()
      abort[Symbol.dispose]()
      unsubscribeViewed()
      clearImmediate(immediate)
      immediate = undefined
      await running
    },
  }
}

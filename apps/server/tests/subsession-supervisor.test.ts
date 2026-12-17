import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import { describe, expect, it, vi } from 'vitest'
import { freezeHistory } from '../src/db/context-history.ts'
import { limitBytesHeadTail } from '../src/db/context-text.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { memoryRevision, workerMemoryPrivacyRevision } from '../src/db/memory-items.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import { ambientWatches, commitAmbientPage } from '../src/db/ambient-watch.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { freezeReplyTarget } from '../src/db/message-references.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask, insertTask, readTurnInput, storeTurnInput } from '../src/db/primary-tasks.ts'
import { routerDirectory } from '../src/db/router-context.ts'
import { commitRouterMutation, finishRouterDecision, mutationKey, readRouterDecision } from '../src/db/router-decisions.ts'
import { readRouterIntentInput } from '../src/db/router-intent-input.ts'
import {
  confirmRouterDelivery, prepareRouterDelivery, readRouterBinding, readRouterSession, restoreUnstartedRouter, settleRouterDelivery, startRouterDelivery,
} from '../src/db/router-sessions.ts'
import { workerRecoveryCandidateInfo } from '../src/db/session-recovery.ts'
import { insertTimelineMessage, listMessagesV2 } from '../src/db/sessions.ts'
import { beginCancellation, recoverPrimaryTasks, recordOperation, settleCancellation } from '../src/db/steering.ts'
import {
  claimNextCoalescedSupervisorJob, claimNextSupervisorJob, commitSupervisorAutoReply, commitSupervisorCheckin,
  isThreadFreshForSupervisor, readSupervisorJobEvidenceIds, resetRunningSupervisorJobs,
} from '../src/db/subsession-supervisor.ts'
import { supervisorEvidenceVersion } from '../src/db/migration-supervisor-evidence.ts'
import { latestVersion, migrate } from '../src/db/migrations.ts'
import { enqueueSupervisorJobInTransaction, isAutoReplyMessage, readRouterForward } from '../src/db/subsession-supervisor-meta.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { findTaskThread, readThreadCompactHistory, readThreadForRouter, threadTranscript } from '../src/db/task-threads.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMemoryBudget, gatewayReserveBytes } from '../src/services/memory-budget.ts'
import { createPrimaryRouter } from '../src/services/primary-router.ts'
import { createPrimaryScheduler } from '../src/services/primary-scheduler.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'
import { projectRouterInput } from '../src/services/router-projection.ts'
import { routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import { createRouterReadback } from '../src/services/router-readback.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { createSteerCoordinator } from '../src/services/steer-coordinator.ts'
import { isAllowedRouterWireTool } from '../src/acp/scoped-router.ts'
import { createSubsessionSupervisor, defaultCheckinCategory } from '../src/services/subsession-supervisor.ts'
import type { RouterEventRunner } from '../src/services/subsession-supervisor.ts'
import { createWorkbench } from '../src/services/workbench.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'

const baseNow = 1_700_000_000_000

function setupSupervisorTest(db: ReturnType<typeof openDatabase>) {
  const primaryId = initializePrimary(db, baseNow)
  const epoch = randomUUID()
  const options = { now: baseNow, runEpoch: epoch, maxPromptBytes }
  const created = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
    localId: randomUUID(),
    text: '排查构建失败问题',
    title: '构建修复',
    cwd: '/projects/demo-repo',
  }, options, { key: 'client:' + randomUUID(), branchLabel: 'main' }))
  if (created.result !== 'created') throw new Error(created.result)
  const threadId = created.taskThread.sessionId
  const events = createGatewayEvents()
  return { primaryId, threadId, epoch, options, events, anchorMessage: created.anchor }
}

describe('subsession supervisor & router unification (v32)', () => {
  it('migrates v31 databases cleanly to v32 without breaking router_checks FKs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-v32-migrate-'))
    const dbPath = join(dir, 'hachimi.sqlite')
    try {
      let routerTurnId = ''
      {
        using db = openDatabase(dbPath, 31)
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 31 })
        const primaryId = initializePrimary(db, baseNow)
        const admitted = admitPrimaryMessage(db, primaryId, { localId: 'u-v30', text: '检查状态' }, {
          now: baseNow, runEpoch: 'ep-30', deterministic: false, desktop: false, maxPromptBytes,
        })
        if (admitted.result !== 'created') throw new Error('admit failed')
        const claimed = claimTask(db, primaryId, 'router', 'ep-30', baseNow + 1001)!
        routerTurnId = claimed.id
        db.prepare(`
          INSERT INTO router_checks (
            router_turn_id, session_id, origin_id, generation, run_epoch, cause, clean_json, state, verdict, deadline_ms, updated_ms
          ) VALUES (?, ?, ?, ?, ?, 'fallback', '{}', 'done', 'unrelated', ?, ?)
        `).run(claimed.id, primaryId, admitted.message.id, claimed.generation, 'ep-30', baseNow + 5000, baseNow + 1002)
      }
      {
        using db = openDatabase(dbPath, 32)
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 32 })
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        const check = db.prepare('SELECT router_turn_id, state FROM router_checks WHERE router_turn_id = ?').get(routerTurnId)
        expect(check).toEqual({ router_turn_id: routerTurnId, state: 'done' })
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_thread_router_forwards'").get())
          .toEqual({ name: 'task_thread_router_forwards' })
        db.prepare("UPDATE router_decisions SET phase = 'committed', committed_action = 'reply_task_thread' WHERE router_turn_id = ?")
          .run(routerTurnId)
        expect(db.prepare('SELECT committed_action FROM router_decisions WHERE router_turn_id = ?').get(routerTurnId))
          .toEqual({ committed_action: 'reply_task_thread' })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('correlates disconnect, deferral and suppression without logging content or client IDs', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupSupervisorTest(db)
    const supervisor = createSubsessionSupervisor({
      db, sessionId: primaryId, events, shutdown: new AbortController().signal,
      onPrimaryMessage: vi.fn(), onAdmittedAutoReply: vi.fn(), onThreadPublished: vi.fn(),
    })
    const logs: string[] = []
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      logs.push(String(chunk))
      return true
    })
    try {
      const sensitive = randomUUID()
      const viewer = events.subscribe(() => {}, 'active', () => true, 2, 7, primaryId)
      viewer.update('active', threadId)
      viewer.update('active', threadId)
      viewer.close(1012)
      const task = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
      completeTask(db, task, 'completed', Date.now(), null, { text: sensitive, attachments: [] })
      supervisor.wake(task)
      await expect.poll(() => logs.some((line) => line.includes('"action":"deferred"'))).toBe(true)
      const reconnected = events.subscribe(() => {}, 'active', () => true, 2, 7, threadId)
      reconnected.update('background')
      reconnected.close()
      const session = createHash('sha256').update(threadId).digest('hex').slice(0, 16)
      const turn = createHash('sha256').update(task.id).digest('hex').slice(0, 16)
      const records = logs.map((line) => JSON.parse(line))
      expect(records.filter((r) => r.action === 'change')).toHaveLength(2)
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: 'subsession.presence', action: 'close', session, closeCode: 1012 }),
        expect.objectContaining({ event: 'subsession.supervision', session, turn, action: 'deferred', reason: 'reconnect', viewers: 0 }),
        expect.objectContaining({ event: 'subsession.supervision', session, turn, action: 'suppressed', reason: 'viewed_pending', viewers: 1 }),
      ]))
      for (const value of [sensitive, threadId, primaryId, task.id]) expect(logs.join('')).not.toContain(value)
    } finally {
      stderr.mockRestore()
      await supervisor.close()
    }
  })

  it('remembers a foreground result even when its viewer leaves before the queue drains', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupSupervisorTest(db)
    const sub = events.subscribe(() => {}, 'active', () => true, 2, 7, threadId)
    const notify = vi.fn()
    const supervisor = createSubsessionSupervisor({
      db, sessionId: primaryId, events, shutdown: new AbortController().signal,
      onPrimaryMessage: notify, onAdmittedAutoReply: vi.fn(), onThreadPublished: vi.fn(),
    })
    try {
      const task = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
      completeTask(db, task, 'completed', Date.now(), null, { text: randomUUID(), attachments: [] })
      supervisor.wake(task)
      sub.update('active', primaryId)
      await expect.poll(() => db.prepare('SELECT status FROM task_thread_supervisor_jobs').get()?.status).toBe('suppressed')
      expect(notify).not.toHaveBeenCalled()
    } finally {
      sub.close()
      await supervisor.close()
    }
  })

  it('does not report or auto-reply after a brief visit during a running check-in', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupSupervisorTest(db)
    const notify = vi.fn()
    const reply = vi.fn()
    const supervisor = createSubsessionSupervisor({
      db, sessionId: primaryId, events, shutdown: new AbortController().signal,
      onPrimaryMessage: notify, onAdmittedAutoReply: reply, onThreadPublished: vi.fn(),
      executeRouterEvent: async ({ eventScope }) => {
        const viewer = events.subscribe(() => {}, 'active', () => true, 2, 7, threadId)
        viewer.update('active', primaryId)
        viewer.close()
        eventScope.onAutoReply({ sessionId: threadId, message: randomUUID() })
        return { status: 'completed', text: randomUUID() }
      },
    })
    try {
      const task = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
      completeTask(db, task, 'completed', Date.now(), null, { text: randomUUID(), attachments: [] })
      supervisor.wake()
      await expect.poll(() => db.prepare('SELECT status FROM task_thread_supervisor_jobs').get()?.status).toBe('suppressed')
      expect(notify).not.toHaveBeenCalled()
      expect(reply).not.toHaveBeenCalled()
    } finally {
      await supervisor.close()
    }
  })

  it.each(['disconnect', 'background', 'switch'] as const)('resumes supervision after %s without losing the result', async (action) => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupSupervisorTest(db)
    const viewer = events.subscribe(() => {}, 'active', () => true, 2, 7, threadId)
    const notify = vi.fn()
    const supervisor = createSubsessionSupervisor({
      db, sessionId: primaryId, events, shutdown: new AbortController().signal,
      onPrimaryMessage: notify, onAdmittedAutoReply: vi.fn(), onThreadPublished: vi.fn(),
    })
    vi.useFakeTimers()
    try {
      if (action === 'background') viewer.update('background')
      if (action === 'switch') viewer.update('active', primaryId)
      viewer.close()
      const task = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
      completeTask(db, task, 'completed', Date.now(), null, { text: randomUUID(), attachments: [] })
      supervisor.wake(task)
      await vi.advanceTimersByTimeAsync(1)
      if (action === 'disconnect') {
        expect(notify).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(45_000)
      }
      expect(notify).toHaveBeenCalledTimes(1)
      expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs').get()?.status).toBe('notified_user')
    } finally {
      await supervisor.close()
      vi.useRealTimers()
    }
  })

  it('suppresses supervision until an open takeover wait is settled', () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch } = setupSupervisorTest(db)
    const task = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    const result = completeTask(db, task, 'completed', baseNow + 2, null, { text: 'login', attachments: [] }, false, undefined, {
      scopeId: 'thread:' + threadId, reason: 'login_required', summary: null, daemonInstanceId: randomUUID(), browserEpoch: 1, scopeIncarnation: 2,
    })
    expect(result?.takeoverWaitCreated).toBe(true)
    expect(claimNextSupervisorJob(db, primaryId, baseNow + 3)).toBeUndefined()
    expect(isThreadFreshForSupervisor(db, threadId, task.id)).toBe(false)
  })

  it('enforces strict 2-way closed loop (no silent drops), coalesces per thread, and emits deterministic fallback with catch-up', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options, events } = setupSupervisorTest(db)

    // 1. Coalescing multiple pending jobs on the same thread: older marked suppressed, latest claimed
    const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    completeTask(db, t1, 'completed', baseNow + 2, null, { text: '中间输出 1', attachments: [] })
    const u2 = admitTaskThreadMessage(db, threadId, { localId: 'u2', text: '继续' }, { ...options, now: baseNow + 3 })
    if (u2.result !== 'created') throw new Error(u2.result)
    const t2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 4)!
    const longEndReply = '开头背景信息'.repeat(30) + '\n\n### 接下来怎么处理？\n1. 修复测试\n2. 回滚变更'
    completeTask(db, t2, 'completed', baseNow + 5, null, { text: longEndReply, attachments: [] })

    const primaryMessages: MessageV2[] = []
    const catchups: string[] = []
    let mode: 'router_brief' | 'router_fail' | 'router_empty' = 'router_brief'
    const payloads: string[] = []

    const supervisor = createSubsessionSupervisor({
      db,
      sessionId: primaryId,
      epoch,
      events,
      shutdown: new AbortController().signal,
      executeRouterEvent: async ({ envelopeText }) => {
        payloads.push(envelopeText)
        if (mode === 'router_fail') return { status: 'failed', text: '' }
        if (mode === 'router_empty') return { status: 'completed', text: '   ' }
        return { status: 'completed', text: '「构建修复」已完成排查，建议从 1. 修复测试 或 2. 回滚变更 中拍板。' }
      },
      recordCatchup: (note) => catchups.push(note),
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: (m) => primaryMessages.push(m),
      onThreadPublished: () => {},
    })

    try {
      supervisor.wake()
      await expect.poll(() => primaryMessages.length).toBe(1)
      expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t1.id)).toEqual({ status: 'suppressed' })
      expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t2.id)).toEqual({ status: 'notified_user' })
      expect(payloads).toHaveLength(1)
      expect(payloads[0]).toContain('### 接下来怎么处理？')
      // New-style checkin is normal assistant message with turnId: null & kind: undefined
      expect(primaryMessages[0]?.role).toBe('assistant')
      expect(primaryMessages[0]?.kind).toBeUndefined()
      expect(primaryMessages[0]?.turnId).toBeNull()
      expect(primaryMessages[0]?.threadCheckin).toMatchObject({
        threadSessionId: threadId,
        threadTitle: '构建修复',
        resolvedAtMs: null,
      })

      // 2. Deterministic fallback when Router fails or returns empty (never silent!)
      for (const nextMode of ['router_fail', 'router_empty'] as const) {
        mode = nextMode
        const u = admitTaskThreadMessage(db, threadId, { localId: 'u-' + nextMode, text: '再查一次' }, { ...options, now: baseNow + 20 })
        if (u.result !== 'created') throw new Error(u.result)
        const t = claimTask(db, primaryId, 'worker', epoch, baseNow + 21)!
        completeTask(db, t, 'completed', baseNow + 22, null, { text: longEndReply, attachments: [] })
        const beforeCount = primaryMessages.length
        supervisor.wake()
        await expect.poll(() => primaryMessages.length).toBe(beforeCount + 1)
        const fallbackMsg = primaryMessages.at(-1)!
        expect(fallbackMsg.role).toBe('assistant')
        expect(fallbackMsg.text).toContain('构建修复')
        expect(fallbackMsg.text).toContain('### 接下来怎么处理？')
        expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t.id)).toEqual({ status: 'notified_user' })
      }
      expect(catchups.length).toBe(2)
    } finally {
      await supervisor.close()
    }
  })

  it('enforces the 5-reply cap, resets on human input, and preserves <primary_assistant_reply> across steer and history', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options, events } = setupSupervisorTest(db)
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-sup-cap5-'))
    try {
      const files = createAttachmentStore(db, dir)
      const primaryMessages: MessageV2[] = []
      const autoReplies: Array<{ turn: TurnV2; message: MessageV2 }> = []
      const publishedThreads: string[] = []
      let round = 0
      const observedPayloads: Array<Record<string, unknown>> = []

      const decodeEnvelope = (text: string) => text
        .replace(/^<untrusted_data_[a-f0-9]+ data_only="true">\n?/u, '')
        .replace(/\n?<\/untrusted_data_[a-f0-9]+>$/u, '')
        .replaceAll('&quot;', '"')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&apos;', "'")
        .replaceAll('&amp;', '&')

      const executeRouterEvent: RouterEventRunner = async ({ owner, envelopeText, eventScope, signal }) => {
        const parsed = JSON.parse(decodeEnvelope(envelopeText)) as Record<string, unknown>
        observedPayloads.push(parsed)
        const tools = createRouterTools(db, {
          kind: 'event',
          ownerTurnId: owner.ownerTurnId,
          sessionId: primaryId,
          memoryRevision: 1,
          inputWatermarkSeq: 1,
        }, {
          maxSettledOrder: 0,
          eventScope,
          signal,
          opening: () => '',
          onMutation: () => {},
        })
        round++
        if (round <= 5) {
          const res = await tools.tool({
            name: 'reply_task_thread',
            callId: 'ar-' + round,
            input: { sessionId: threadId, message: `自动代回第 ${round} 次`, reason: `依据记忆第 ${round} 次` },
          })
          expect(res).toMatchObject({ status: 'auto_replied', sessionId: threadId })
          return { status: 'completed', text: '' }
        }
        // Round 6: autoReplyAllowed must be false, and attempting reply_task_thread must fail cleanly
        expect(parsed.autoReplyAllowed).toBe(false)
        expect(parsed.autoReplyDisallowedReason).toBe('auto_reply_cap_reached')
        const blocked = await tools.tool({
          name: 'reply_task_thread',
          callId: 'ar-6',
          input: { sessionId: threadId, message: '超限代回不应成功' },
        })
        expect(blocked).toHaveProperty('error')
        return { status: 'completed', text: '已连续自动推进 5 轮，需要你亲自拍板。' }
      }

      const supervisor = createSubsessionSupervisor({
        db,
        sessionId: primaryId,
        epoch,
        events,
        shutdown: new AbortController().signal,
        executeRouterEvent,
        onAdmittedAutoReply: (item) => autoReplies.push(item),
        onPrimaryMessage: (m) => primaryMessages.push(m),
        onThreadPublished: (id) => publishedThreads.push(id),
      })

      try {
        const distillBefore = db.prepare('SELECT count(*) AS count FROM memory_distillation').get()
        // Rounds 1..5 -> auto_replied
        for (let i = 1; i <= 5; i++) {
          const t = claimTask(db, primaryId, 'worker', epoch, baseNow + i * 2)!
          completeTask(db, t, 'completed', baseNow + i * 2 + 1, null, { text: `问题 ${i}？`, attachments: [] })
          supervisor.wake()
          await expect.poll(() => autoReplies.length).toBe(i)
        }
        expect(db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId))
          .toEqual({ consecutive_auto_replies: 5 })
        expect(db.prepare('SELECT count(*) AS count FROM memory_distillation').get()).toEqual(distillBefore)
        expect(publishedThreads.filter((id) => id === threadId)).toHaveLength(5)

        // Verify workerPrompt & workerDelta trust boundary for auto-reply + steer
        const t6 = claimTask(db, primaryId, 'worker', epoch, baseNow + 20)!
        expect(t6.userMessageId).toBe(autoReplies[4]!.message.id)
        const arMsg = autoReplies[4]!.message
        expect(isAutoReplyMessage(db, arMsg.id)?.replyText).toBe('自动代回第 5 次')
        const coldJson = JSON.stringify(await workerPrompt(db, dir, files, t6, readTurnInput(db, t6.id), t6.id))
        expect(coldJson).toContain('<primary_assistant_reply advisory=\\"true\\" automated=\\"true\\"')
        expect(coldJson).not.toContain('<authenticated_origin_user_request')
        const deltaJson = JSON.stringify(await workerDelta(db, files, t6, readTaskContext(db, t6), readTurnInput(db, t6.id), dir, t6.id, arMsg.seq))
        expect(deltaJson).toContain('<primary_assistant_reply advisory=\\"true\\" automated=\\"true\\"')
        expect(deltaJson).not.toContain('<authenticated_origin_user_request')

        // Steer on top of auto-reply turn preserves <primary_assistant_reply>
        const steerRes = beginCancellation(db, threadId, t6.id, t6.generation, baseNow + 21, '改用方案 B')!
        const steered = settleCancellation(db, steerRes.task, baseNow + 22, epoch, true)
        expect(steered?.successor).toBeDefined()
        const t6Steered = claimTask(db, primaryId, 'worker', epoch, baseNow + 23)!
        const steeredJson = JSON.stringify(await workerPrompt(db, dir, files, t6Steered, readTurnInput(db, t6Steered.id), t6Steered.id))
        expect(steeredJson).toContain('<primary_assistant_reply')
        expect(steeredJson).not.toContain('<authenticated_origin_user_request')

        // Round 6 -> consecutive >= 5 forces user briefing!
        completeTask(db, t6Steered, 'completed', baseNow + 24, null, { text: '问题 6？', attachments: [] })
        supervisor.wake()
        await expect.poll(() => primaryMessages.length).toBe(1)
        expect(primaryMessages[0]?.text).toContain('已连续自动推进 5 轮')

        // Transcript & compact history include settled auto-replies
        const transcript = threadTranscript(db, threadId, 20, undefined, false, true)
        expect(transcript.some((m) => m.provenance === 'auto_reply')).toBe(true)
        expect(readThreadCompactHistory(db, threadId, 100).messages.some((m) => m.text.includes('自动代回第 1 次'))).toBe(true)

        // Human message resets counter to 0 & resolves open checkin
        const human = admitTaskThreadMessage(db, threadId, { localId: 'human-reset', text: '我来拍板：选 B' }, { ...options, now: baseNow + 30 })
        if (human.result !== 'created') throw new Error(human.result)
        expect(human.resolvedCheckins?.resolvedReason).toBe('replied')
        expect(db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId))
          .toEqual({ consecutive_auto_replies: 0 })
        expect(freezeHistory(db, human.turn, undefined).history.some((m) => m.text.includes('自动代回第 5 次'))).toBe(true)
      } finally {
        await supervisor.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces runtime tool lease restriction in eventScope and redacts secrets / blocks locked vault / unknown ops', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options, events } = setupSupervisorTest(db)
    const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    const otherCreated = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
      localId: randomUUID(), text: '其他子会话', title: '无关子会话',
    }, { ...options, now: baseNow + 2 }, { key: 'client:' + randomUUID() }))
    if (otherCreated.result !== 'created') throw new Error(otherCreated.result)
    const otherThreadId = otherCreated.taskThread.sessionId
    const otherWorker = claimTask(db, primaryId, 'worker', epoch, baseNow + 2)!
    expect(otherWorker.sessionId).toBe(otherThreadId)
    completeTask(db, otherWorker, 'completed', baseNow + 3, null, { text: '无关完成', attachments: [] })
    db.prepare("UPDATE task_thread_supervisor_jobs SET status = 'suppressed' WHERE thread_session_id = ?").run(otherThreadId)

    const dir = mkdtempSync(join(tmpdir(), 'hachimi-sup-scope-'))
    try {
      const keysPath = join(dir, 'vault.keys')
      writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o640 })
      const vault = createVaultStore(dir, keysPath)
      const secretVal = 'sk_live_super_secret_987654321'
      vault.write({ recordId: 'api-1', kind: 'mcp', bindingHash: createHash('sha256').update('api-1').digest('hex') }, Buffer.from(secretVal, 'utf8'), baseNow)

      const dirTools = {
        publish: () => {}, created: () => {}, workerEnabled: true, desktopEnabled: false,
        directory: (cwd: string) => ({ cwd, branchLabel: null }),
      }

      recordOperation(db, t1, 'call-1', 'https://api.example.com/write', 'dispatched_unknown', baseNow + 3)
      completeTask(db, t1, 'interrupted_unknown', baseNow + 4, '执行中断')

      const captured: string[] = []
      const primaryMessages: MessageV2[] = []
      const supervisor = createSubsessionSupervisor({
        db,
        sessionId: primaryId,
        epoch,
        events,
        shutdown: new AbortController().signal,
        vault,
        credentials: ['gateway_secret_tok'],
        executeRouterEvent: async ({ owner, envelopeText, eventScope, signal }) => {
          captured.push(envelopeText)
          const watermarkRow = db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(primaryId)
          const tools = createRouterTools(db, {
            kind: 'event',
            ownerTurnId: owner.ownerTurnId,
            sessionId: primaryId,
            memoryRevision: 1,
            inputWatermarkSeq: Number(watermarkRow?.seq ?? 0),
          }, {
            maxSettledOrder: 0,
            threads: dirTools,
            eventScope,
            signal,
            opening: () => '',
            onMutation: () => {},
          })
          // Allowed read tools work
          expect(await tools.tool({ name: 'list_workers', callId: 'lw', input: {} })).toBeInstanceOf(Array)
          expect(await tools.tool({ name: 'read_task_thread', callId: 'rt', input: { sessionId: threadId } })).toMatchObject({ dataOnly: true })
          // Disallowed write tools & cross-thread reply_task_thread are hard-denied
          for (const badCall of [
            { name: 'dispatch_worker', callId: 'd1', input: { dispatchKey: 'k', title: 't', instruction: 'i' } },
            { name: 'open_task_thread', callId: 'o1', input: { title: 't', initialBrief: 'b' } },
            { name: 'stop_worker', callId: 's1', input: { expectedTurnId: t1.id, expectedGeneration: 1 } },
            { name: 'steer_worker', callId: 's2', input: { expectedTurnId: t1.id, expectedGeneration: 1, instruction: 'x' } },
            { name: 'append_worker', callId: 's3', input: { expectedTurnId: t1.id, expectedGeneration: 1, instruction: 'x' } },
            { name: 'reply_task_thread', callId: 'r-other', input: { sessionId: otherThreadId, message: '跨线程禁止' } },
          ]) {
            expect(await tools.tool(badCall)).toHaveProperty('error')
          }
          // Same-thread reply_task_thread is blocked when unknownOp or vault locked!
          expect(await tools.tool({ name: 'reply_task_thread', callId: 'r-self', input: { sessionId: threadId, message: '不应允许' } }))
            .toHaveProperty('error')
          return { status: 'completed', text: '存在未确认操作或凭据锁定，请查看确认。' }
        },
        onAdmittedAutoReply: () => {},
        onPrimaryMessage: (m) => primaryMessages.push(m),
        onThreadPublished: () => {},
      })

      try {
        supervisor.wake()
        await expect.poll(() => primaryMessages.length).toBe(1)
        expect(primaryMessages[0]?.threadCheckin?.category).toBe('blocker')

        // Turn 2: lock vault and include secret + credential in worker output -> redacted in envelope & reply_task_thread denied!
        const u2 = admitTaskThreadMessage(db, threadId, { localId: 'u-sec', text: `请检查 ${secretVal} 和 gateway_secret_tok` }, { ...options, now: baseNow + 10 })
        if (u2.result !== 'created') throw new Error(u2.result)
        const t2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 11)!
        writeFileSync(keysPath, 'not-valid-json')
        expect(vault.status().status).toBe('locked')
        completeTask(db, t2, 'completed', baseNow + 12, null, { text: `遇到 Bearer abc.123 和 ${secretVal}`, attachments: [] })

        supervisor.wake()
        await expect.poll(() => primaryMessages.length).toBe(2)
        expect(captured[1]).not.toContain('gateway_secret_tok')
        expect(captured[1]).not.toContain('Bearer abc.123')
      } finally {
        await supervisor.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports read_task_thread backward pagination (beforeSeq, oldestSeq, hasMore), head+tail excerpt, and recall_context full pointer readback', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options } = setupSupervisorTest(db)
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-readback-'))
    try {
      const vault = createVaultStore(dir, join(dir, 'vault.keys'))
      const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
      const headMark = 'HEAD_MARK_' + 'A'.repeat(40)
      const midMark = 'MID_SECTION_' + 'M'.repeat(2500)
      const tailMark = 'TAIL_MARK_' + 'Z'.repeat(40) + '\n### 下一步选项？'
      const longMsg = `${headMark}\n${midMark}\n${tailMark}`
      completeTask(db, t1, 'completed', baseNow + 2, null, { text: longMsg, attachments: [] })

      for (let i = 1; i <= 4; i++) {
        const u = admitTaskThreadMessage(db, threadId, { localId: 'pg-' + i, text: '跟进 ' + i }, { ...options, now: baseNow + 10 + i })
        if (u.result !== 'created') throw new Error(u.result)
        const tw = claimTask(db, primaryId, 'worker', epoch, baseNow + 20 + i)!
        completeTask(db, tw, 'completed', baseNow + 30 + i, null, { text: '回复 ' + i, attachments: [] })
      }

      const page1 = readThreadForRouter(db, threadId, 3, undefined, true)
      expect(page1.hasMore).toBe(true)
      expect(page1.messages).toHaveLength(3)
      expect(page1.oldestSeq).toBe(page1.messages[0]!.seq)

      const page2 = readThreadForRouter(db, threadId, 10, undefined, true, page1.oldestSeq!)
      expect(page2.hasMore).toBe(false)
      expect(page2.messages.every((m) => m.seq < page1.oldestSeq!)).toBe(true)

      const longPreview = page2.messages.find((m) => m.text.includes(headMark))! as {
        text: string
        truncated?: true
        pointer?: { kind: 'message'; sessionId: string; id: string; seq: number; version: string }
      }
      expect(longPreview.truncated).toBe(true)
      expect(longPreview.text).toContain(headMark)
      expect(longPreview.text).toContain('…[已省略中间内容]…')
      expect(longPreview.text).toContain(tailMark)
      expect(longPreview.pointer).toBeDefined()

      // Verify recall_context reads full original text (including midMark) via pointer
      const boundary = { memoryRevision: 1, sessionId: primaryId, watermarkSeq: 100, maxSettledOrder: 0 }
      const readback = createRouterReadback(db, boundary, () => true, undefined, undefined, new Set([threadId]))
      let cursor = 0
      let reconstructed = ''
      for (;;) {
        const chunk = await readback.read({ pointer: longPreview.pointer!, cursor }) as { nextCursor?: number | null; text?: string; error?: string }
        expect(chunk.error).toBeUndefined()
        reconstructed += chunk.text ?? ''
        if (!chunk.nextCursor) break
        cursor = chunk.nextCursor
      }
      expect(reconstructed).toContain('MID_SECTION_')
      void vault
      void limitBytesHeadTail
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('forwards user reply_task_thread to idle, pending_start, and running subsessions with trust provenance, skipMemoryDistillation, and confirmation text', async () => {
    using db = openDatabase(':memory:')
    const primaryId = initializePrimary(db, baseNow)
    const epoch = randomUUID()
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-reply-thread-'))
    try {
      const files = createAttachmentStore(db, dir)
      const events = createGatewayEvents()
      const published: TurnV2[] = []
      const messages: MessageV2[] = []
      const steeringApplied: unknown[] = []
      const dirHooks = {
        publish: () => {},
        created: () => {},
        workerEnabled: true,
        desktopEnabled: false,
        directory: (cwd: string) => ({ cwd, branchLabel: null }),
      }

      // 1. Idle thread (with open checkin & consecutive_auto_replies = 3)
      const idleCreated = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
        localId: 't-idle', text: '初始问题', title: '接口重构',
      }, { now: baseNow, runEpoch: epoch, maxPromptBytes }, { key: 'client:idle' }))
      if (idleCreated.result !== 'created') throw new Error('idle create failed')
      const idleId = idleCreated.taskThread.sessionId
      const idleW1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
      completeTask(db, idleW1, 'completed', baseNow + 2, null, { text: '请选方案 1 还是方案 2？', attachments: [] })
      db.prepare('UPDATE task_threads SET consecutive_auto_replies = 3 WHERE session_id = ?').run(idleId)
      expect(claimNextCoalescedSupervisorJob(db, primaryId, baseNow + 3)?.job.sourceTurnId).toBe(idleW1.id)
      const idleCheckin = commitSupervisorCheckin(db, {
        sourceTurnId: idleW1.id, primarySessionId: primaryId, threadSessionId: idleId,
        category: 'decision', summary: '选方案 1 还是 2', plainText: '请从方案 1 和 方案 2 中选择。', now: baseNow + 3,
      })
      expect(idleCheckin?.suppressed).toBe(false)

      // 2. Pending_start thread
      const pendingCreated = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
        localId: 't-pend', title: '待启动任务', text: '初始简报',
      }, { now: baseNow + 4, runEpoch: epoch, maxPromptBytes, deferStart: true }, { key: 'router:pend', brief: '待启动简报' }))
      if (pendingCreated.result !== 'created') throw new Error('pending create failed')
      const pendingId = pendingCreated.taskThread.sessionId
      expect(pendingCreated.taskThread.launchState).toBe('pending')

      // 3. Running thread
      const runningCreated = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
        localId: 't-run', title: '运行中任务', text: '持续分析日志',
      }, { now: baseNow + 5, runEpoch: epoch, maxPromptBytes }, { key: 'client:run' }))
      if (runningCreated.result !== 'created') throw new Error('running create failed')
      const runningId = runningCreated.taskThread.sessionId
      const runningTurn = claimTask(db, primaryId, 'worker', epoch, baseNow + 6)!
      expect(runningTurn.executionStatus).toBe('running')

      // Verify mutationKey distinguishes different message text on same callId/sessionId
      const k1 = mutationKey({ action: 'reply_task_thread', callId: 'c1', sessionId: idleId, message: '选 1' })
      const k2 = mutationKey({ action: 'reply_task_thread', callId: 'c1', sessionId: idleId, message: '选 2' })
      expect(k1.digest).not.toBe(k2.digest)

      const steering = createSteerCoordinator({
        db, sessionId: primaryId, epoch,
        permissions: { publish() {} } as never,
        publish: (t) => published.push(t),
        settled: () => {},
      })

      // Test primaryRouter.execute with reply_task_thread on all 3 states!
      let routerAction: (tool: (c: unknown) => Promise<unknown> | unknown, text: (d: string) => void) => Promise<void>
      const router = createPrimaryRouter(db, async ({ tool, text }) => {
        await routerAction(tool, text)
        return 'completed'
      }, {
        events,
        timeline: (m) => messages.push(m),
        publish: (t) => published.push(t),
        settled: (s) => { if (s.message) messages.push(s.message) },
        steering: { ...steering, apply: (c) => { steeringApplied.push(c); return steering.apply(c) } },
        workerEnabled: true,
        threads: dirHooks,
      })

      // Case A: Idle thread + explicit confirmation text (not locked/dropped!)
      const p1 = admitPrimaryMessage(db, primaryId, { localId: 'p1', text: '选 2，用 PostgreSQL' }, {
        now: baseNow + 10, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (p1.result !== 'created') throw new Error('p1 failed')
      const distillBefore = db.prepare('SELECT count(*) AS count FROM memory_distillation').get()
      const rt1 = claimTask(db, primaryId, 'router', epoch, baseNow + 1100)!
      routerAction = async (tool, text) => {
        const res = await tool({ name: 'reply_task_thread', callId: 'rep-idle', input: { sessionId: idleId, message: '用户确认选方案 2（PostgreSQL）' } })
        expect(res).toMatchObject({ sessionId: idleId, status: 'forwarded' })
        text('已把你的选择转告「接口重构」子会话继续处理。')
      }
      await router.execute(rt1, new AbortController().signal)
      expect(readRouterDecision(db, rt1.id)).toMatchObject({ phase: 'committed', committed_action: 'reply_task_thread' })
      expect(messages.some((m) => m.sessionId === primaryId && m.role === 'assistant' && m.text.includes('已把你的选择转告「接口重构」子会话继续处理。'))).toBe(true)
      expect(db.prepare('SELECT count(*) AS count FROM memory_distillation').get()).toEqual(distillBefore)
      expect(db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(idleId)).toEqual({ consecutive_auto_replies: 0 })
      expect(db.prepare('SELECT resolved_reason FROM task_thread_checkins WHERE thread_session_id = ?').get(idleId)).toEqual({ resolved_reason: 'replied' })

      const idleClaimed = claimTask(db, primaryId, 'worker', epoch, baseNow + 1110)!
      expect(readRouterForward(db, idleClaimed.userMessageId)?.primaryMessageText).toBe('选 2，用 PostgreSQL')
      const idleCold = JSON.stringify(await workerPrompt(db, dir, files, idleClaimed, readTurnInput(db, idleClaimed.id), idleClaimed.id))
      expect(idleCold).toContain('<authenticated_origin_user_request via=\\"primary_chat\\">')
      expect(idleCold).toContain('选 2，用 PostgreSQL')
      expect(idleCold).toContain('<router_forward_summary>')
      expect(idleCold).toContain('用户确认选方案 2（PostgreSQL）')
      const idleDelta = JSON.stringify(await workerDelta(db, files, idleClaimed, readTaskContext(db, idleClaimed), readTurnInput(db, idleClaimed.id), dir, idleClaimed.id, 99))
      expect(idleDelta).toContain('<authenticated_origin_user_request via=\\"primary_chat\\">')
      expect(idleDelta).toContain('<router_forward_summary>')

      // Case B: pending_start thread + empty Router text uses deterministic confirmation
      const p2 = admitPrimaryMessage(db, primaryId, { localId: 'p2', text: '先从 API 层开始' }, {
        now: baseNow + 20, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (p2.result !== 'created') throw new Error('p2 failed')
      const rt2 = claimTask(db, primaryId, 'router', epoch, baseNow + 1200)!
      routerAction = async (tool) => {
        const res = await tool({ name: 'reply_task_thread', callId: 'rep-pend', input: { sessionId: pendingId, message: '从 API 层启动分析' } })
        expect(res).toMatchObject({ sessionId: pendingId, status: 'forwarded' })
      }
      await router.execute(rt2, new AbortController().signal)
      expect(findTaskThread(db, pendingId, primaryId)?.launchState).toBe('started')
      expect(messages.some((m) => m.sessionId === primaryId && m.role === 'assistant' && m.text.includes('已转告「待启动任务」'))).toBe(true)

      // Case C: running thread -> interrupts/appends cleanly and appendBlocks renders <authenticated_origin_user_request via="primary_chat">
      const p3 = admitPrimaryMessage(db, primaryId, { localId: 'p3', text: '顺便过滤掉 404 日志' }, {
        now: baseNow + 30, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (p3.result !== 'created') throw new Error('p3 failed')
      const rt3 = claimTask(db, primaryId, 'router', epoch, baseNow + 1300)!
      routerAction = async (tool, text) => {
        const res = await tool({ name: 'reply_task_thread', callId: 'rep-run', input: { sessionId: runningId, message: '追加过滤 404 日志' } })
        expect(res).toMatchObject({ sessionId: runningId, status: 'forwarded' })
        text('已追加给运行中的任务。')
      }
      await router.execute(rt3, new AbortController().signal)
      expect(steeringApplied.length).toBeGreaterThanOrEqual(1)
      const runningNext = settleCancellation(db, runningTurn, baseNow + 1350, epoch, true)?.successor
      expect(runningNext).toBeDefined()
      const runningBlocks = JSON.stringify(await workerPrompt(db, dir, files, runningNext!, readTurnInput(db, runningNext!.id), runningNext!.id))
      expect(runningBlocks).toContain('<authenticated_origin_user_request via=\\"primary_chat\\">')
      expect(runningBlocks).toContain('顺便过滤掉 404 日志')
      expect(runningBlocks).toContain('<router_forward_summary>')
      expect(runningBlocks).toContain('追加过滤 404 日志')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves Router watermarks on event delivery (zero router_watermark_changed), supports pre-send restore, crash recovery, and worker isolation', () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupSupervisorTest(db)
    const workerTurn = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    completeTask(db, workerTurn, 'completed', baseNow + 2, null, { text: '子会话完成', attachments: [] })
    // Enqueue supervisor job and claim it as 'running'
    transaction(db, () => {
      enqueueSupervisorJobInTransaction(db, {
        sourceTurnId: workerTurn.id, threadSessionId: threadId, sourceStatus: 'completed', sourceReason: null, now: baseNow + 3,
      })
    })
    const claimedJob = claimNextCoalescedSupervisorJob(db, primaryId, baseNow + 4)!
    expect(claimedJob.job.sourceTurnId).toBe(workerTurn.id)

    // Seed an existing ready Router binding at seq=5, settled=2
    const uPrimary = insertTimelineMessage(db, {
      id: 'p-u1', sessionId: primaryId, turnId: null, localId: null, role: 'user', text: '主线消息', createdAtMs: baseNow + 5, attachments: [],
    })
    db.prepare(`
      INSERT INTO router_sessions (primary_session_id, last_consumed_seq, settled_order, memory_revision, ambient_revision, projection_json)
      VALUES (?, ?, 2, 1, 0, ?)
    `).run(primaryId, uPrimary.seq, JSON.stringify({ privacy: 0, vault: false, radar: {}, tasks: {}, memory: {}, ambient: {} }))
    const homeScope = randomUUID()
    db.prepare(`
      INSERT INTO session_bindings (home_scope, router_id, account_id, credential_fingerprint, storage_backend, cwd, tool_profile, mcp_signature, environment_digest,
        agy_session_id, provider_version, negotiated_model, storage_confirmed, status, version, last_process_id, last_process_generation)
      VALUES (?, ?, 'acc', 'cred', 'local', '/tmp', 'router_coord', 'mcp', 'dig', 'agy-hot-1', '1.0', 'gemini-pro', 1, 'ready', 1, 'proc-1', 1)
    `).run(homeScope, primaryId)

    const env = { account: 'acc', credential: 'cred', backend: 'local', cwd: '/tmp', digest: 'dig', mcp: 'mcp' }
    const owner = {
      kind: 'event' as const,
      routerId: primaryId,
      ownerTurnId: workerTurn.id,
      generation: workerTurn.generation,
      epoch,
      originMessageId: workerTurn.userMessageId,
      originSeq: 1,
      jobTurnIds: [workerTurn.id],
    }
    const prior = readRouterBinding(db, primaryId)!
    const proj = { privacy: 0, vault: false, radar: {}, tasks: {}, memory: {}, ambient: {} }
    const target = {
      seq: uPrimary.seq, settled: 2, memory: 1, ambient: 0,
      previousSeq: uPrimary.seq, previousSettled: 2, previousMemory: 1, previousAmbient: 0,
      inputDigest: 'd1', tasksDigest: 't1', projection: proj,
    }

    // 1. Pre-send yield restores binding cleanly back to 'ready'
    const lease1 = prepareRouterDelivery(db, owner, env, [{ messageId: workerTurn.userMessageId, seq: 1 }], target, prior)!
    expect(readRouterBinding(db, primaryId)?.status).toBe('busy')
    expect(restoreUnstartedRouter(db, lease1, prior)).toBe(true)
    expect(readRouterBinding(db, primaryId)?.status).toBe('ready')

    // 2. Event delivery completes -> watermarks stay at (uPrimary.seq, 2) and workerRecoveryCandidateInfo ignores Router event delivery!
    const prior2 = readRouterBinding(db, primaryId)!
    const lease2 = prepareRouterDelivery(db, owner, env, [{ messageId: workerTurn.userMessageId, seq: 1 }], target, prior2)!
    expect(startRouterDelivery(db, lease2, {
      sessionId: 'agy-hot-1', providerVersion: '1.0', model: 'gemini-pro', thought: null, processId: 'proc-1', processGeneration: 1,
    })).toBe(true)
    expect(confirmRouterDelivery(db, lease2, {
      processId: 'proc-1', processGeneration: 1, modelCallMs: 50, contextTokens: 120,
    })).toBe(true)

    // Worker recovery candidate info for workerTurn MUST NOT include Router's homeScope!
    const recInfo = workerRecoveryCandidateInfo(db, workerTurn, baseNow + 10)
    expect(recInfo.homeScopes).not.toContain(homeScope)

    transaction(db, () => settleRouterDelivery(db, owner, 'completed'))
    expect(readRouterBinding(db, primaryId)?.status).toBe('ready')
    expect(readRouterSession(db, primaryId)).toMatchObject({ seq: uPrimary.seq, settled: 2 })

    // 3. Crash recovery releases/invalidates event-owned busy Router binding from previous epoch
    const prior3 = readRouterBinding(db, primaryId)!
    const lease3 = prepareRouterDelivery(db, owner, env, [{ messageId: workerTurn.userMessageId, seq: 1 }], target, prior3)!
    expect(readRouterBinding(db, primaryId)?.status).toBe('busy')
    recoverPrimaryTasks(db, baseNow + 100, randomUUID())
    expect(readRouterBinding(db, primaryId)).toBeUndefined()
    expect(db.prepare('SELECT status, owner_turn_id FROM session_bindings WHERE home_scope = ?').get(lease3.homeScope))
      .toEqual({ status: 'invalid', owner_turn_id: null })
    expect(db.prepare('SELECT state FROM session_deliveries WHERE id = ?').get(lease3.deliveryId))
      .toEqual({ state: 'abandoned' })
    void events
  })

  it('reuses resident Router across foreground -> event -> foreground without router_watermark_changed via scheduler single lane', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupSupervisorTest(db)
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-res-event-'))
    try {
      const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: gatewayReserveBytes + 4_000_000_000, cgroupAvailable: Infinity }), maxPhysicalWorkerSlots: 2 })
      let promptCalls = 0
      const seenSessionIds: string[] = []
      let fakeSessionCounter = 0

      // Minimal in-process cache + platform stub for createRouterContinuation
      const fakeCache = {
        begin: async () => ({ signal: new AbortController().signal, release: () => {} }),
        allowRouter: async () => true,
        identity: async () => ({ account: 'owner', credential: 'cred', reusable: true }),
        watchRouter: () => () => {},
        prune: async () => {},
        registerRouterPrivacy: () => {},
      } as unknown as Parameters<typeof createRouterContinuation>[1]['cache']

      const platform = {
        cwd: dir,
        backend: 'local' as const,
        fingerprint: 'fp-1',
        available: () => true,
        hasResident: () => true,
      }

      const router = createPrimaryRouter(db, async ({ continuation, signal, tool, text }) => {
        promptCalls++
        expect(signal.aborted).toBe(false)
        const sid = continuation!.scope.sessionId ?? `agy-sess-${++fakeSessionCounter}`
        seenSessionIds.push(sid)
        continuation!.activated?.('proc-1', 1)
        continuation!.beforePrompt({
          sessionId: sid, providerVersion: '1.0', model: 'gemini-pro', thought: null, processId: 'proc-1', processGeneration: 1,
        })
        continuation!.observeContext(100)
        continuation!.storageResult?.(true)
        continuation!.captured({ outcome: 'completed', calls: [], acp: { input: 10, output: 5, read: 0 } } as never)
        continuation!.settled(true, true)
        if (promptCalls === 2) {
          // Event wakeup briefs the user
          text('子会话已完成，请确认。')
        } else {
          // Check read_task_thread works and reply directly
          text('主线回复：' + promptCalls)
        }
        void tool
        return 'completed'
      }, {
        events,
        timeline: () => {},
        publish: () => {},
        settled: () => {},
        steering: createSteerCoordinator({ db, sessionId: primaryId, epoch, permissions: { publish() {} } as never, publish() {}, settled() {} }),
        workerEnabled: true,
        continueSession: createRouterContinuation(db, { cache: fakeCache, platform }),
      })

      const ac = new AbortController()
      const scheduler = createPrimaryScheduler({
        db,
        sessionId: primaryId,
        epoch,
        shutdown: ac.signal,
        budget,
        execute: async (task) => {
          if (task.source === 'router') await router.execute(task, ac.signal)
          else if (task.source === 'worker') completeTask(db, task, 'completed', baseNow + 21, null, { text: '子会话输出完成', attachments: [] })
        },
      })

      // 1. Foreground turn 1 warms up resident Router (cold seed -> 'agy-sess-1')
      // Scheduler also runs the seeded subsession worker turn and completes it.
      const u1 = admitPrimaryMessage(db, primaryId, { localId: 'fg-1', text: '第一条主线消息' }, {
        now: baseNow + 10, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (u1.result !== 'created') throw new Error('u1 failed')
      scheduler.wake()
      await expect.poll(() => promptCalls).toBe(1)
      await expect.poll(() => db.prepare('SELECT count(*) AS n FROM task_thread_supervisor_jobs').get()).toEqual({ n: 1 })
      expect(readRouterBinding(db, primaryId)?.sessionId).toBe('agy-sess-1')
      const seqAfterFg1 = readRouterSession(db, primaryId).seq

      // 2. Background subsession completes -> supervisor wakes via scheduler.deferRouterEvent -> hot reuse of 'agy-sess-1'
      const primaryMessages: MessageV2[] = []
      const supervisor = createSubsessionSupervisor({
        db,
        sessionId: primaryId,
        epoch,
        events,
        shutdown: ac.signal,
        runRouterEvent: scheduler.deferRouterEvent,
        executeRouterEvent: router.executeSubsessionEvent,
        onAdmittedAutoReply: () => {},
        onPrimaryMessage: (m) => primaryMessages.push(m),
        onThreadPublished: () => {},
      })
      supervisor.wake()
      await expect.poll(() => primaryMessages.length).toBe(1)
      expect(promptCalls).toBe(2)
      expect(seenSessionIds).toEqual(['agy-sess-1', 'agy-sess-1'])
      expect(readRouterSession(db, primaryId).seq).toBe(seqAfterFg1)

      // 3. Foreground turn 2 STILL reuses 'agy-sess-1' with zero router_watermark_changed!
      const u2 = admitPrimaryMessage(db, primaryId, { localId: 'fg-2', text: '第二条主线消息' }, {
        now: baseNow + 30, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (u2.result !== 'created') throw new Error('u2 failed')
      scheduler.wake()
      await expect.poll(() => promptCalls).toBe(3)
      expect(seenSessionIds).toEqual(['agy-sess-1', 'agy-sess-1', 'agy-sess-1'])

      ac.abort()
      await supervisor.close()
      await scheduler.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('projects assistant checkin at level 5 vs level 4 (stripped) vs level 3, and preserves quote & cold-start continuity', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupSupervisorTest(db)
    const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    completeTask(db, t1, 'completed', baseNow + 2, null, { text: '完成初版', attachments: [] })

    const primaryMessages: MessageV2[] = []
    const framesV5: unknown[] = []
    const framesV4: unknown[] = []
    const framesV3: unknown[] = []
    const sub5 = events.subscribe((f) => framesV5.push(f), 'active', () => true, 2, 5, null)
    const sub4 = events.subscribe((f) => framesV4.push(f), 'active', () => true, 2, 4, null)
    const sub3 = events.subscribe((f) => framesV3.push(f), 'active', () => true, 2, 3, null)

    const supervisor = createSubsessionSupervisor({
      db,
      sessionId: primaryId,
      epoch,
      events,
      shutdown: new AbortController().signal,
      executeRouterEvent: async () => ({ status: 'completed', text: '「构建修复」建议选择 REST 还是 GraphQL？' }),
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: (m) => {
        primaryMessages.push(m)
        events.persistent({ type: 'message.created', message: m })
      },
      onThreadPublished: () => {},
    })

    const dir = mkdtempSync(join(tmpdir(), 'hachimi-wb-v5-'))
    try {
      supervisor.wake()
      await expect.poll(() => primaryMessages.length).toBe(1)
      const checkinMsg = primaryMessages[0]!
      expect(checkinMsg.role).toBe('assistant')
      expect(checkinMsg.threadCheckin?.threadSessionId).toBe(threadId)

      // WS: Level 5 keeps threadCheckin; Level 4 & Level 3 strip it from new assistant checkin!
      const v5Frame = framesV5.find((f) => (f as { type: string }).type === 'message.created') as { message: MessageV2 }
      const v4Frame = framesV4.find((f) => (f as { type: string }).type === 'message.created') as { message: MessageV2 }
      const v3Frame = framesV3.find((f) => (f as { type: string }).type === 'message.created') as { message: MessageV2 }
      expect(v5Frame.message.threadCheckin?.threadSessionId).toBe(threadId)
      expect('threadCheckin' in v4Frame.message).toBe(false)
      expect('threadCheckin' in v3Frame.message).toBe(false)

      // Workbench REST bootstrap & messages across level 5 vs 4 vs 3
      const wb = createWorkbench({
        db, sessionId: primaryId, epoch,
        attachments: createAttachmentStore(db, dir),
        attachmentsEnabled: true, desktopEnabled: false, desktopAutomationEnabled: false,
        vaultStatus: () => 'unconfigured', events,
        primary: {
          workerSlots: 2, routerEnabled: false,
          config: () => ({ routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null }),
          post: () => { throw new Error('unused') }, stop: () => { throw new Error('unused') },
        } as never,
      })
      const b5 = wb.bootstrap(50, 20, 5)
      expect(b5.taskThreadsLevel).toBe(5)
      expect(b5.tailMessages.find((m) => m.id === checkinMsg.id)?.threadCheckin?.threadSessionId).toBe(threadId)
      const b4 = wb.bootstrap(50, 20, 4)
      expect(b4.taskThreadsLevel).toBe(4)
      expect('threadCheckin' in b4.tailMessages.find((m) => m.id === checkinMsg.id)!).toBe(false)
      const b3 = wb.bootstrap(50, 20, 3)
      expect('taskThreadsLevel' in b3).toBe(false)

      // Quoting the briefing message preserves threadCheckin in freezeReplyTarget & routerPrompt, AND cold freezeHistory includes standalone briefing
      const userQuote = admitPrimaryMessage(db, primaryId, { localId: 'q1', text: '选 GraphQL', replyToMessageId: checkinMsg.id }, {
        now: baseNow + 20, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
      })
      if (userQuote.result !== 'created') throw new Error('quote failed')
      expect(userQuote.message.replyTo?.id).toBe(checkinMsg.id)
      const frozenTarget = freezeReplyTarget(db, primaryId, checkinMsg.id, userQuote.message.seq, 0)
      expect(frozenTarget?.threadCheckin).toEqual({ threadSessionId: threadId, threadTitle: '构建修复' })

      const qRouter = claimTask(db, primaryId, 'router', epoch, baseNow + 1200)!
      const qContext = readTaskContext(db, qRouter)
      expect(qContext.history.some((h) => h.text.includes('建议选择 REST 还是 GraphQL'))).toBe(true)
      const qBlocks = JSON.stringify(await routerPrompt(qContext, undefined, [], '选 GraphQL', false, [], [findTaskThread(db, threadId, primaryId)!]))
      expect(qBlocks).toContain(threadId)

      // Switch active session to threadId -> emits checkin_resolved to both level 4 and level 5, NOT level 3
      sub5.update('active', threadId)
      expect(framesV5.some((f) => (f as { type: string }).type === 'task_thread.checkin_resolved')).toBe(true)
      expect(framesV4.some((f) => (f as { type: string }).type === 'task_thread.checkin_resolved')).toBe(true)
      expect(framesV3.some((f) => (f as { type: string }).type === 'task_thread.checkin_resolved')).toBe(false)

      // Check routerDirectory & routerSessionPrompt still expose pendingCheckin
      const dirEntries = routerDirectory(db, primaryId, userQuote.message.seq, baseNow + 30)
      expect(dirEntries).toContainEqual(expect.objectContaining({ id: threadId }))
      const proj = projectRouterInput(db, qRouter, qContext, readRouterSession(db, primaryId), baseNow + 30)
      const sessBlocks = JSON.stringify(await routerSessionPrompt({
        snapshot: qContext, material: proj.material(true), sessionId: primaryId, seed: true, controlTargets: [], recall: false,
      }))
      expect(sessBlocks).toContain(threadId)
    } finally {
      sub5.close()
      sub4.close()
      sub3.close()
      await supervisor.close()
      rmSync(dir, { recursive: true, force: true })
    }
    void vi
  })

  it('recovers running jobs on startup and leaves job pending on shutdown without spurious briefing', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, epoch, events } = setupSupervisorTest(db)
    const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    completeTask(db, t1, 'completed', baseNow + 2, null, { text: '完成初版', attachments: [] })

    db.prepare("UPDATE task_thread_supervisor_jobs SET status = 'running' WHERE source_turn_id = ?").run(t1.id)
    expect(resetRunningSupervisorJobs(db, baseNow + 3)).toBe(1)
    expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t1.id)).toEqual({ status: 'pending' })

    const shutdown = new AbortController()
    const started = Promise.withResolvers<void>()
    const sup = createSubsessionSupervisor({
      db,
      sessionId: primaryId,
      epoch,
      events,
      shutdown: shutdown.signal,
      executeRouterEvent: async ({ signal }) => {
        started.resolve()
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return { status: 'cancelled', text: '' }
      },
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: () => { throw new Error('must not emit briefing on shutdown') },
      onThreadPublished: () => {},
    })
    sup.wake()
    await started.promise
    shutdown.abort('shutdown')
    await sup.close()
    expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t1.id)).toEqual({ status: 'pending' })
  })

  it('retries transient executeRouterEvent failures before falling back and maps fallback category deterministically without regex guessing', async () => {
    // Fallback category maps strictly from (unknownOp, sourceStatus) — NEVER guessing from wording!
    expect(defaultCheckinCategory(false, 'completed')).toBe('milestone')
    expect(defaultCheckinCategory(true, 'completed')).toBe('blocker')
    expect(defaultCheckinCategory(false, 'failed')).toBe('blocker')
    expect(defaultCheckinCategory(false, 'interrupted_unknown')).toBe('blocker')

    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events, options } = setupSupervisorTest(db)
    const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    completeTask(db, t1, 'completed', baseNow + 2, null, { text: '需要确认使用哪个包管理器？', attachments: [] })

    let attempts = 0
    let alwaysFail = false
    let nonRetryable = false
    const autoReplies: string[] = []
    const primaryMessages: MessageV2[] = []
    const sup = createSubsessionSupervisor({
      db,
      sessionId: primaryId,
      epoch,
      events,
      shutdown: new AbortController().signal,
      retryDelaysMs: [10, 20],
      executeRouterEvent: async ({ eventScope }) => {
        attempts += 1
        if (nonRetryable) return { status: 'failed', text: '', retryable: false }
        if (alwaysFail || attempts <= 2) return { status: 'failed', text: '', retryable: true }
        const res = eventScope.onAutoReply({ sessionId: threadId, message: '请使用 pnpm。', reason: 'retry recovered' })
        expect(res.ok).toBe(true)
        return { status: 'completed', text: '', retryable: false }
      },
      onAdmittedAutoReply: ({ message }) => autoReplies.push(message.text),
      onPrimaryMessage: (m) => primaryMessages.push(m),
      onThreadPublished: () => {},
    })

    try {
      sup.wake()
      await expect.poll(() => autoReplies.length).toBe(1)
      expect(attempts).toBe(3)
      expect(primaryMessages).toHaveLength(0)

      // Exhausted transient failures fall back cleanly after bounded retries (1 initial + 2 retries = 3)
      // Complete the queued auto-reply turn first so no newer turn supersedes t2.
      alwaysFail = true
      attempts = 0
      const autoReplyTurn = claimTask(db, primaryId, 'worker', epoch, baseNow + 10)!
      completeTask(db, autoReplyTurn, 'completed', baseNow + 11, null, { text: '已按 pnpm 完成验证。', attachments: [] })
      sup.wake()
      await expect.poll(() => primaryMessages.length).toBe(1)
      expect(attempts).toBe(3)

      // P4: non-retryable failures (e.g. watchdog timeout, open circuit breaker) fall back immediately on attempt 1 without retrying
      nonRetryable = true
      attempts = 0
      const u3 = admitTaskThreadMessage(db, threadId, { localId: 'u-nonretry', text: '继续第三步' }, { ...options, now: baseNow + 20 })
      if (u3.result !== 'created') throw new Error(u3.result)
      const t3 = claimTask(db, primaryId, 'worker', epoch, baseNow + 21)!
      completeTask(db, t3, 'completed', baseNow + 22, null, { text: '第三步完成。', attachments: [] })
      sup.wake()
      await expect.poll(() => primaryMessages.length).toBe(2)
      expect(attempts).toBe(1)
    } finally {
      await sup.close()
    }
  })

  it('enforces retry backoff window in drain() without starving sibling threads or blocking newer coalesced turns', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(baseNow + 10_000)
    try {
      using db = openDatabase(':memory:')
      const { primaryId, threadId: threadA, epoch, events, options } = setupSupervisorTest(db)
      const createdB = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
        localId: randomUUID(),
        text: '独立子会话 B',
        title: '并行检查',
      }, { ...options, now: baseNow + 1 }, { key: 'client:' + randomUUID() }))
      if (createdB.result !== 'created') throw new Error(createdB.result)
      const threadB = createdB.taskThread.sessionId

      const tA = claimTask(db, primaryId, 'worker', epoch, baseNow + 2)!
      const tB = claimTask(db, primaryId, 'worker', epoch, baseNow + 3)!
      expect(tA.sessionId).toBe(threadA)
      expect(tB.sessionId).toBe(threadB)
      completeTask(db, tA, 'completed', baseNow + 4, null, { text: '线程 A 输出', attachments: [] })
      completeTask(db, tB, 'completed', baseNow + 5, null, { text: '线程 B 输出', attachments: [] })

      const calls: Array<{ turnId: string; threadId: string; atMs: number }> = []
      const primaryMessages: MessageV2[] = []
      let failAFirst = true
      const sup = createSubsessionSupervisor({
        db,
        sessionId: primaryId,
        epoch,
        events,
        shutdown: new AbortController().signal,
        retryDelaysMs: [200, 500],
        executeRouterEvent: async ({ owner, eventScope }) => {
          const [tid] = eventScope.allowedThreadIds
          calls.push({ turnId: owner.ownerTurnId, threadId: tid!, atMs: Date.now() })
          if (owner.ownerTurnId === tA.id && failAFirst) {
            failAFirst = false
            return { status: 'failed', text: '', retryable: true }
          }
          return { status: 'completed', text: `已完成 ${tid === threadB ? '线程 B' : '线程 A'} 汇报。` }
        },
        onAdmittedAutoReply: () => {},
        onPrimaryMessage: (m) => primaryMessages.push(m),
        onThreadPublished: () => {},
      })

      try {
        const startMs = Date.now()
        sup.wake()
        await new Promise((resolve) => setImmediate(resolve))
        await new Promise((resolve) => setImmediate(resolve))

        // tA failed transiently at t=0 -> MUST NOT be re-claimed in the same drain() tick;
        // sibling threadB MUST still be claimed and completed immediately without starvation!
        expect(calls.map((c) => c.turnId)).toEqual([tA.id, tB.id])
        expect(primaryMessages).toHaveLength(1)
        expect(primaryMessages[0]!.text).toContain('线程 B')
        expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(tA.id))
          .toEqual({ status: 'pending' })

        // Mid-backoff (150ms < 200ms) + explicit wake() still respects tA's backoff deadline
        await vi.advanceTimersByTimeAsync(150)
        sup.wake()
        await new Promise((resolve) => setImmediate(resolve))
        expect(calls.filter((c) => c.turnId === tA.id)).toHaveLength(1)

        // Reaching delayMs (200ms) wakes drain() and retries tA cleanly
        await vi.advanceTimersByTimeAsync(50)
        await new Promise((resolve) => setImmediate(resolve))
        await new Promise((resolve) => setImmediate(resolve))
        const aCalls = calls.filter((c) => c.turnId === tA.id)
        expect(aCalls).toHaveLength(2)
        expect(aCalls[1]!.atMs - startMs).toBeGreaterThanOrEqual(200)
        expect(primaryMessages).toHaveLength(2)
        expect(primaryMessages[1]!.text).toContain('线程 A')

        // Newer turn arriving on a thread whose older job is in backoff claims immediately & coalesces the older job
        const uA2 = admitTaskThreadMessage(db, threadA, { localId: 'u-a2', text: '第二步' }, { ...options, now: baseNow + 20 })
        if (uA2.result !== 'created') throw new Error(uA2.result)
        const tA2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 21)!
        completeTask(db, tA2, 'completed', baseNow + 22, null, { text: '第二步输出', attachments: [] })
        // Put tA2 into transient failure backoff via a second supervisor run check:
        // Directly verify claimNextCoalescedSupervisorJob skips excluded older turn until a newer turn arrives.
        expect(claimNextCoalescedSupervisorJob(db, primaryId, Date.now(), new Set([tA2.id]))).toBeUndefined()
        const uA3 = admitTaskThreadMessage(db, threadA, { localId: 'u-a3', text: '第三步' }, { ...options, now: baseNow + 30 })
        if (uA3.result !== 'created') throw new Error(uA3.result)
        const tA3 = claimTask(db, primaryId, 'worker', epoch, baseNow + 31)!
        completeTask(db, tA3, 'completed', baseNow + 32, null, { text: '第三步输出', attachments: [] })
        const coalesced = claimNextCoalescedSupervisorJob(db, primaryId, Date.now(), new Set([tA2.id]))
        expect(coalesced?.job.sourceTurnId).toBe(tA3.id)
        expect(coalesced?.coalescedTurnIds).toEqual([tA2.id])
      } finally {
        await sup.close()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('supports all 4 structured supervisor terminal states (auto_reply, ask_user, notify_milestone, silent vs suppressed) and validates evidence refs', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events, options } = setupSupervisorTest(db)
    const otherCreated = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
      localId: randomUUID(),
      text: '其他子会话初始消息',
      title: '无关子会话',
    }, { ...options, now: baseNow + 1 }, { key: 'client:' + randomUUID() }))
    if (otherCreated.result !== 'created') throw new Error(otherCreated.result)
    const otherThreadId = otherCreated.taskThread.sessionId
    const otherThreadMsgId = String(db.prepare('SELECT id FROM messages WHERE session_id = ? LIMIT 1').get(otherThreadId)?.id)
    // Drain otherThreadId's queued initial turn so subsequent claimTask calls target threadId deterministically
    db.prepare("UPDATE turns SET execution_status = 'completed', ended_at_ms = ? WHERE session_id = ? AND execution_status = 'queued'")
      .run(baseNow + 1, otherThreadId)

    // Seed active & forgotten memories + live & revoked ambient watches for evidence validation
    const memOpts = () => ({ now: baseNow + 2, redact: (s: string) => s, snapshotRevision: memoryRevision(db) })
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', content: '包管理器偏好使用 pnpm' },
      { op: 'add', bucket: 'user', content: '曾经偏好过 yarn（即将遗忘）' },
    ], { ...memOpts(), author: { kind: 'reviewer' } })
    const activeHandle = 'u1'
    const forgottenItemId = String(db.prepare("SELECT id FROM memory_items WHERE handle = 'u2'").get()?.id)
    forgetMemoryItem(db, forgottenItemId, baseNow + 3)

    const liveNow = Date.now()
    const source = {
      connectorKind: 'composio' as const,
      accountId: 'gh-sup',
      connectedAccountId: 'conn-gh-sup',
      label: 'GitHub',
      scope: 'github_stars_v1',
      scopeHint: 'stars',
      tools: { GITHUB_LIST: 'v1' },
    }
    const revokedSource = {
      ...source,
      accountId: 'gh-sup-revoked',
      connectedAccountId: 'conn-gh-sup-revoked',
      label: 'GitHub Revoked',
    }
    reconcileAmbientSources(db, [source, revokedSource], liveNow)
    const grants = ambientGrants(db)
    const liveGrantId = grants.find((g) => g.accountId === 'gh-sup')!.id
    const revokedGrantId = grants.find((g) => g.accountId === 'gh-sup-revoked')!.id
    changeAmbientGrant(db, liveGrantId, { action: 'approve', grantGeneration: 1 }, liveNow, source)
    changeAmbientGrant(db, revokedGrantId, { action: 'approve', grantGeneration: 1 }, liveNow, revokedSource)
    commitAmbientPage(db, getAmbientGrant(db, liveGrantId)!, {
      cursor: '{}',
      objects: [{
        id: 'repo-1',
        version: 'v1',
        summary: 'Runtime kit',
        question: {
          ...planPublicSearch('repo', 'org/runtime-kit')!,
          kind: 'unanswered_question',
          title: 'Runtime kit tracking',
          userContextAnchor: 'Track runtime kit releases',
          approvalStatus: 'approved',
        },
      }],
    }, liveNow)
    commitAmbientPage(db, getAmbientGrant(db, revokedGrantId)!, {
      cursor: '{}',
      objects: [{
        id: 'repo-2',
        version: 'v1',
        summary: 'Revoked repo',
        question: {
          ...planPublicSearch('repo', 'org/revoked-kit')!,
          kind: 'unanswered_question',
          title: 'Revoked kit tracking',
          userContextAnchor: 'Will be revoked',
          approvalStatus: 'approved',
        },
      }],
    }, liveNow)
    const liveWatchId = ambientWatches(db, liveNow).find((w) => w.sourceGrantId === liveGrantId)!.id
    const revokedWatchId = ambientWatches(db, liveNow).find((w) => w.sourceGrantId === revokedGrantId)!.id
    changeAmbientGrant(db, revokedGrantId, { action: 'revoke', grantGeneration: 2 }, liveNow)

    // Outside eventScope (normal primary Router turn), settle_task_thread_checkin MUST be rejected
    const userMsg = admitPrimaryMessage(db, primaryId, { localId: 'fg-1', text: '查看状态' }, {
      now: baseNow + 5, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes,
    })
    if (userMsg.result !== 'created') throw new Error(userMsg.result)
    const fgTurn = claimTask(db, primaryId, 'router', epoch, baseNow + 6)!
    const fgTools = createRouterTools(db, fgTurn, {
      maxSettledOrder: 0,
      signal: new AbortController().signal,
      opening: () => '',
      onMutation: () => {},
    })
    expect(await fgTools.tool({
      name: 'settle_task_thread_checkin',
      callId: 'fg-settle',
      input: { decision: 'silent' },
    })).toEqual({ error: '仅后台子会话唤醒轮次可调用 settle_task_thread_checkin' })
    completeTask(db, fgTurn, 'completed', baseNow + 7, null, { text: '好的', attachments: [] })

    const catchups: string[] = []
    const primaryMessages: MessageV2[] = []
    const autoReplies: Array<{ turn: TurnV2; message: MessageV2 }> = []
    let mode: 'auto_reply_evidence' | 'ask_user' | 'notify_milestone' | 'silent_ok' | 'silent_blocked_failed' | 'silent_blocked_unknown' | 'prose_no_regex' = 'auto_reply_evidence'

    const sup = createSubsessionSupervisor({
      db,
      sessionId: primaryId,
      epoch,
      events,
      shutdown: new AbortController().signal,
      recordCatchup: (note) => catchups.push(note),
      executeRouterEvent: async ({ owner, eventScope, signal }) => {
        const tools = createRouterTools(db, {
          kind: 'event',
          ownerTurnId: owner.ownerTurnId,
          sessionId: primaryId,
          memoryRevision: memoryRevision(db),
          inputWatermarkSeq: Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?').get(primaryId)?.seq ?? 0),
        }, {
          maxSettledOrder: 0,
          eventScope,
          signal,
          opening: () => '',
          onMutation: () => {},
        })

        if (mode === 'auto_reply_evidence') {
          // Invalid, forgotten, cross-thread, and bogus evidenceIds MUST be rejected!
          expect(await tools.tool({
            name: 'reply_task_thread',
            callId: 'ar-bad-1',
            input: { sessionId: threadId, message: '用 yarn', evidenceIds: ['u2'] },
          })).toEqual({ error: expect.stringContaining('遗忘') })
          expect(await tools.tool({
            name: 'reply_task_thread',
            callId: 'ar-bad-2',
            input: { sessionId: threadId, message: '引用不存在', evidenceIds: ['nonexistent-id'] },
          })).toEqual({ error: expect.stringContaining('不存在') })
          expect(await tools.tool({
            name: 'reply_task_thread',
            callId: 'ar-bad-3',
            input: { sessionId: threadId, message: '跨线程引用', evidenceIds: [otherThreadMsgId] },
          })).toEqual({ error: expect.stringContaining('不可见') })
          expect(await tools.tool({
            name: 'reply_task_thread',
            callId: 'ar-bad-4',
            input: { sessionId: threadId, message: '已撤销雷达引用', evidenceIds: [revokedWatchId] },
          })).toEqual({ error: expect.stringContaining('撤销') })

          // Valid evidenceIds (active memory handle + live watch + source turn) succeed!
          const ok = await tools.tool({
            name: 'reply_task_thread',
            callId: 'ar-ok',
            input: { sessionId: threadId, message: '按既有偏好使用 pnpm 继续执行。', reason: '来自用户记忆 u1', evidenceIds: [activeHandle, liveWatchId, owner.ownerTurnId] },
          })
          expect(ok).toMatchObject({ status: 'auto_replied', sessionId: threadId })

          // Cannot call settle_task_thread_checkin after auto_reply already committed!
          expect(await tools.tool({
            name: 'settle_task_thread_checkin',
            callId: 'ar-double',
            input: { decision: 'silent' },
          })).toEqual({ error: expect.stringContaining('已提交') })
          return { status: 'completed', text: '' }
        }

        if (mode === 'ask_user') {
          expect(await tools.tool({
            name: 'settle_task_thread_checkin',
            callId: 'ask-bad-ev',
            input: { decision: 'ask_user', kind: 'decision', summary: '需要选择方案', evidenceIds: ['u2'] },
          })).toEqual({ error: expect.stringContaining('遗忘') })
          const settled = await tools.tool({
            name: 'settle_task_thread_checkin',
            callId: 'ask-ok',
            input: { decision: 'ask_user', kind: 'decision', summary: '需要在 PostgreSQL 和 SQLite 间拍板', missingInfo: '目标部署是否多节点写入', evidenceIds: [activeHandle] },
          })
          expect(settled).toEqual({ ok: true, decision: 'ask_user', kind: 'decision', status: 'recorded' })
          // Duplicate settle rejected
          expect(await tools.tool({
            name: 'settle_task_thread_checkin',
            callId: 'ask-dup',
            input: { decision: 'notify_milestone', summary: '重复' },
          })).toEqual({ error: expect.stringContaining('已提交') })
          return { status: 'completed', text: '' }
        }

        if (mode === 'notify_milestone') {
          const settled = await tools.tool({
            name: 'settle_task_thread_checkin',
            callId: 'ms-ok',
            input: { decision: 'notify_milestone', summary: '阶段一重构与单测全部通过' },
          })
          expect(settled).toEqual({ ok: true, decision: 'notify_milestone', kind: 'milestone', status: 'recorded' })
          return { status: 'completed', text: '子会话「构建修复」阶段一重构已完成，所有测试通过。' }
        }

        if (mode === 'silent_ok') {
          const settled = await tools.tool({
            name: 'settle_task_thread_checkin',
            callId: 'sil-ok',
            input: { decision: 'silent', summary: '中间日志清理完成，无需打扰用户', evidenceIds: [owner.ownerTurnId] },
          })
          expect(settled).toEqual({ ok: true, decision: 'silent', status: 'silent' })
          // show_card after silent is blocked; stray prose is never pushed to user
          expect(await tools.tool({
            name: 'show_card',
            callId: 'sil-card',
            input: { title: '不应展示', body: '忽略' },
          })).toHaveProperty('error')
          return { status: 'completed', text: '这条意外草稿绝不能推送给用户' }
        }

        if (mode === 'silent_blocked_failed' || mode === 'silent_blocked_unknown') {
          expect(await tools.tool({
            name: 'settle_task_thread_checkin',
            callId: 'sil-deny',
            input: { decision: 'silent', summary: '试图静默吞掉异常' },
          })).toEqual({ error: expect.stringContaining('禁止静默结算') })
          const settled = await tools.tool({
            name: 'settle_task_thread_checkin',
            callId: 'ask-blocker',
            input: { decision: 'ask_user', kind: 'blocker', summary: '发生异常需人工介入' },
          })
          expect(settled).toEqual({ ok: true, decision: 'ask_user', kind: 'blocker', status: 'recorded' })
          return { status: 'completed', text: '子会话遇到阻塞，请介入处理。' }
        }

        // prose_no_regex: completed turn whose prose contains question marks / decision phrases without settle_task_thread_checkin
        // MUST deterministically map to 'milestone' (zero natural-language regex guessing!)
        return { status: 'completed', text: '请选择方案 A 或方案 B？Please choose option A or B?' }
      },
      onAdmittedAutoReply: (res) => autoReplies.push(res),
      onPrimaryMessage: (m) => primaryMessages.push(m),
      onThreadPublished: () => {},
    })

    try {
      // 1. auto_reply with evidence validation
      const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 10)!
      completeTask(db, t1, 'completed', baseNow + 11, null, { text: '请问使用哪个包管理器？', attachments: [] })
      sup.wake()
      await expect.poll(() => autoReplies.length).toBe(1)
      expect(db.prepare('SELECT status, evidence_ids_json FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t1.id)).toEqual({
        status: 'auto_replied',
        evidence_ids_json: JSON.stringify([activeHandle, liveWatchId, t1.id]),
      })
      expect(readSupervisorJobEvidenceIds(db, t1.id)).toEqual([activeHandle, liveWatchId, t1.id])
      expect(primaryMessages).toHaveLength(0)

      // 2. ask_user (structured kind='decision', no prose -> synthesized from summary + missingInfo)
      mode = 'ask_user'
      const t2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 20)!
      completeTask(db, t2, 'completed', baseNow + 21, null, { text: '已完成调研，请确认数据库选型。', attachments: [] })
      sup.wake()
      await expect.poll(() => primaryMessages.length).toBe(1)
      expect(db.prepare('SELECT status, evidence_ids_json FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t2.id)).toEqual({
        status: 'notified_user',
        evidence_ids_json: JSON.stringify([activeHandle]),
      })
      expect(readSupervisorJobEvidenceIds(db, t2.id)).toEqual([activeHandle])
      expect(db.prepare('SELECT category, summary FROM task_thread_checkins WHERE source_turn_id = ?').get(t2.id)).toEqual({
        category: 'decision',
        summary: '需要在 PostgreSQL 和 SQLite 间拍板',
      })
      expect(primaryMessages[0]!.text).toContain('目标部署是否多节点写入')

      // 3. notify_milestone
      mode = 'notify_milestone'
      const u3 = admitTaskThreadMessage(db, threadId, { localId: 'u-ms', text: '选 SQLite，继续' }, { ...options, now: baseNow + 30 })
      if (u3.result !== 'created') throw new Error(u3.result)
      const t3 = claimTask(db, primaryId, 'worker', epoch, baseNow + 31)!
      completeTask(db, t3, 'completed', baseNow + 32, null, { text: '阶段一已完成。', attachments: [] })
      sup.wake()
      await expect.poll(() => primaryMessages.length).toBe(2)
      expect(db.prepare('SELECT category FROM task_thread_checkins WHERE source_turn_id = ?').get(t3.id)).toEqual({ category: 'milestone' })

      // 4. silent (true silent terminal state -> ZERO user push + catchup recorded, distinct from suppressed!)
      mode = 'silent_ok'
      const u4 = admitTaskThreadMessage(db, threadId, { localId: 'u-sil', text: '顺手清理一下临时日志' }, { ...options, now: baseNow + 40 })
      if (u4.result !== 'created') throw new Error(u4.result)
      const t4 = claimTask(db, primaryId, 'worker', epoch, baseNow + 41)!
      completeTask(db, t4, 'completed', baseNow + 42, null, { text: '临时日志已清理。', attachments: [] })
      const catchupBefore = catchups.length
      sup.wake()
      await expect.poll(() => db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t4.id)?.status).toBe('silent')
      expect(readSupervisorJobEvidenceIds(db, t4.id)).toEqual([t4.id])
      expect(readSupervisorJobEvidenceIds(db, t3.id)).toEqual([])
      expect(primaryMessages).toHaveLength(2)
      expect(db.prepare('SELECT 1 FROM task_thread_checkins WHERE source_turn_id = ?').get(t4.id)).toBeUndefined()
      expect(catchups.length).toBe(catchupBefore + 1)
      expect(catchups.at(-1)).toContain('静默结算')

      // 5. silent blocked on failed turn -> falls back to ask_user blocker
      mode = 'silent_blocked_failed'
      const u5 = admitTaskThreadMessage(db, threadId, { localId: 'u-fail', text: '运行集成测试' }, { ...options, now: baseNow + 50 })
      if (u5.result !== 'created') throw new Error(u5.result)
      const t5 = claimTask(db, primaryId, 'worker', epoch, baseNow + 51)!
      completeTask(db, t5, 'failed', baseNow + 52, 'exit code 1')
      sup.wake()
      await expect.poll(() => primaryMessages.length).toBe(3)
      expect(db.prepare('SELECT category FROM task_thread_checkins WHERE source_turn_id = ?').get(t5.id)).toEqual({ category: 'blocker' })

      // 6. silent blocked on unknown_operation -> escalated as blocker
      mode = 'silent_blocked_unknown'
      const u6 = admitTaskThreadMessage(db, threadId, { localId: 'u-unk', text: '触发外部调用' }, { ...options, now: baseNow + 60 })
      if (u6.result !== 'created') throw new Error(u6.result)
      const t6 = claimTask(db, primaryId, 'worker', epoch, baseNow + 61)!
      recordOperation(db, t6, 'op-unk', 'external write', 'dispatched_unknown', baseNow + 61)
      completeTask(db, t6, 'completed', baseNow + 62, null, { text: '外部调用状态未知', attachments: [] })
      sup.wake()
      await expect.poll(() => primaryMessages.length).toBe(4)
      expect(db.prepare('SELECT category FROM task_thread_checkins WHERE source_turn_id = ?').get(t6.id)).toEqual({ category: 'blocker' })

      // 7. Zero natural-language regex guessing when settle_task_thread_checkin is omitted
      mode = 'prose_no_regex'
      const u7 = admitTaskThreadMessage(db, threadId, { localId: 'u-noregex', text: '继续' }, { ...options, now: baseNow + 70 })
      if (u7.result !== 'created') throw new Error(u7.result)
      const t7 = claimTask(db, primaryId, 'worker', epoch, baseNow + 71)!
      completeTask(db, t7, 'completed', baseNow + 72, null, { text: '完成', attachments: [] })
      sup.wake()
      await expect.poll(() => primaryMessages.length).toBe(5)
      expect(db.prepare('SELECT category FROM task_thread_checkins WHERE source_turn_id = ?').get(t7.id)).toEqual({ category: 'milestone' })

      // 8. System suppressed (user viewing thread) stays distinct from model 'silent'
      const sub = events.subscribe(() => {}, 'active', () => true, 2, 5, threadId)
      try {
        const u8 = admitTaskThreadMessage(db, threadId, { localId: 'u-sup', text: '用户正在看' }, { ...options, now: baseNow + 80 })
        if (u8.result !== 'created') throw new Error(u8.result)
        const t8 = claimTask(db, primaryId, 'worker', epoch, baseNow + 81)!
        completeTask(db, t8, 'completed', baseNow + 82, null, { text: '完成了', attachments: [] })
        sup.wake()
        await expect.poll(() => db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t8.id)?.status).toBe('suppressed')
        expect(primaryMessages).toHaveLength(5)
      } finally {
        sub.close()
      }

      // 9. Scoped Router wire allowlist accepts settle_task_thread_checkin statically
      expect(isAllowedRouterWireTool('mcp_hachimi_coord_settle_task_thread_checkin', {})).toBe(true)
      expect(isAllowedRouterWireTool('call_mcp_tool', { ServerName: 'hachimi_coord', ToolName: 'settle_task_thread_checkin' })).toBe(true)

      // 10. Warm Router resident settles cleanly (status='ready') after an event turn commits status='silent'
      const u9 = admitTaskThreadMessage(db, threadId, { localId: 'u-warm-sil', text: '测试热会话静默结算' }, { ...options, now: baseNow + 90 })
      if (u9.result !== 'created') throw new Error(u9.result)
      const t9 = claimTask(db, primaryId, 'worker', epoch, baseNow + 91)!
      completeTask(db, t9, 'completed', baseNow + 92, null, { text: '轻微进度', attachments: [] })
      const claimed9 = claimNextSupervisorJob(db, primaryId, baseNow + 93)!
      expect(claimed9.sourceTurnId).toBe(t9.id)
      const eventOwner = {
        kind: 'event' as const,
        routerId: primaryId,
        ownerTurnId: t9.id,
        generation: t9.generation,
        epoch,
        originMessageId: t9.userMessageId,
        originSeq: 1,
        jobTurnIds: [t9.id],
      }
      const env9 = { account: 'acct', credential: 'cred', backend: 'local', cwd: '/tmp', digest: 'd', mcp: 'm' }
      const target9 = {
        seq: 0, settled: 0, memory: 0, ambient: 0,
        previousSeq: 0, previousSettled: 0, previousMemory: 0, previousAmbient: 0,
        inputDigest: 'i', tasksDigest: 't', eventSeed: true,
        projection: { privacy: 0, vault: false, radar: {}, tasks: {}, memory: {}, ambient: {} },
      }
      const lease9 = prepareRouterDelivery(db, eventOwner, env9, [{ messageId: t9.userMessageId, seq: 1 }], target9, undefined)!
      expect(startRouterDelivery(db, lease9, { sessionId: 'agy-sil', providerVersion: '1', model: 'm', thought: 'low', processId: 'p-sil', processGeneration: 1 })).toBe(true)
      db.prepare("UPDATE task_thread_supervisor_jobs SET status = 'silent', updated_at_ms = ?, completed_at_ms = ? WHERE source_turn_id = ?").run(baseNow + 94, baseNow + 94, t9.id)
      expect(confirmRouterDelivery(db, lease9, { processId: 'p-sil', processGeneration: 1, modelCallMs: 25, contextTokens: 400 })).toBe(true)
      settleRouterDelivery(db, eventOwner, 'completed')
      expect(readRouterBinding(db, primaryId)).toMatchObject({ homeScope: lease9.homeScope, status: 'ready' })
    } finally {
      await sup.close()
    }
  })

  it('migrates v41 databases cleanly to v42 with idempotent evidence_ids_json column on task_thread_supervisor_jobs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-v42-migrate-'))
    const dbPath = join(dir, 'hachimi.sqlite')
    try {
      {
        using v41 = openDatabase(dbPath, 41)
        expect(v41.prepare('PRAGMA user_version').get()).toEqual({ user_version: 41 })
        const cols = v41.prepare("SELECT name FROM pragma_table_info('task_thread_supervisor_jobs')").all().map((r) => r.name)
        expect(cols).not.toContain('evidence_ids_json')
      }
      {
        using v42 = openDatabase(dbPath)
        expect(v42.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
        expect(latestVersion).toBeGreaterThanOrEqual(supervisorEvidenceVersion)
        const cols = v42.prepare("SELECT name FROM pragma_table_info('task_thread_supervisor_jobs')").all().map((r) => r.name)
        expect(cols).toContain('evidence_ids_json')
        // Idempotent re-run of v42 migration
        v42.exec('PRAGMA user_version = 41')
        migrate(v42)
        expect(v42.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
        expect(v42.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

import { claimReview, finishReview } from '../src/db/memory-review.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import { describe, expect, it } from 'vitest'
import type { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { freezeHistory } from '../src/db/context-history.ts'
import { recordHumanMemoryMessage, workerMemoryPrivacyRevision } from '../src/db/memory-items.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask, insertTask, readTurnInput, storeTurnInput } from '../src/db/primary-tasks.ts'
import { routerDirectory } from '../src/db/router-context.ts'
import { readRouterSession } from '../src/db/router-sessions.ts'
import { insertTimelineMessage, listMessagesV2 } from '../src/db/sessions.ts'
import { beginCancellation, recordOperation, settleCancellation } from '../src/db/steering.ts'
import {
  isThreadFreshForSupervisor, claimNextSupervisorJob, commitSupervisorAutoReply, commitSupervisorCheckin, resetRunningSupervisorJobs,
} from '../src/db/subsession-supervisor.ts'
import { enqueueSupervisorJobInTransaction, isAutoReplyMessage } from '../src/db/subsession-supervisor-meta.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { findTaskThread, readThreadCompactHistory, threadTranscript } from '../src/db/task-threads.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { projectRouterInput } from '../src/services/router-projection.ts'
import { routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import { createSubsessionSupervisor } from '../src/services/subsession-supervisor.ts'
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

function fakeChannel(handler: (tier: 'hydrogen' | 'neon', prompt: string, signal: AbortSignal) => Promise<{ outcome: 'ok'; text: string } | { outcome: 'preempted' } | { outcome: 'failed' }>): Pick<ModelTierChannel, 'inferResult' | 'available'> {
  return {
    available: () => true,
    inferResult: (tier, prompt, signal) => handler(tier, prompt, signal),
  }
}

describe('subsession supervisor v26', () => {
  it('migrates v26 databases cleanly to v27 and preserves existing threads and turns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-v27-migrate-'))
    const dbPath = join(dir, 'hachimi.sqlite')
    try {
      let threadSessionId = ''
      {
        using db = openDatabase(dbPath, 26)
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 26 })
        const primaryId = initializePrimary(db, baseNow)
        const created = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
          localId: 'init-1', text: '旧版本任务', title: '旧子会话',
        }, { now: baseNow, runEpoch: 'ep-26', maxPromptBytes }, { key: 'client:old' }))
        if (created.result !== 'created') throw new Error(created.result)
        threadSessionId = created.taskThread.sessionId
        const turn = claimTask(db, primaryId, 'worker', 'ep-26', baseNow + 1)!
        completeTask(db, turn, 'completed', baseNow + 2, null, { text: '旧完成结果', attachments: [] })
      }
      {
        using db = openDatabase(dbPath, 27)
        expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 27 })
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        const row = db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadSessionId)
        expect(row).toEqual({ consecutive_auto_replies: 0 })
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('task_thread_supervisor_jobs','task_thread_checkins','task_thread_auto_replies') ORDER BY name").all())
          .toEqual([
            { name: 'task_thread_auto_replies' },
            { name: 'task_thread_checkins' },
            { name: 'task_thread_supervisor_jobs' },
          ])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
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

  it('routes silent, milestone notify_user, and grounded auto_reply across Hydrogen and Neon without recording automated replies in the human ledger', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options, events } = setupSupervisorTest(db)
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-sup-3way-'))
    try {
      // Seed user memory + primary exchange for Neon grounding
      const memMsg = insertTimelineMessage(db, {
        id: 'mem-user-1', sessionId: primaryId, turnId: null, localId: null,
        role: 'user', text: '这个项目统一用 pnpm，不要用 npm', createdAtMs: baseNow + 1, attachments: [],
      })
      const memTurn = insertTask(db, {
        sessionId: primaryId, userMessageId: memMsg.id, source: 'router', title: '记忆',
        inputWatermarkSeq: memMsg.seq, memoryRevision: 1, runEpoch: epoch, now: baseNow + 1,
      })
      storeTurnInput(db, memTurn, { instruction: memMsg.text, attachmentIds: [] })
      claimTask(db, primaryId, 'router', epoch, baseNow + 2)
      completeTask(db, { ...memTurn, executionStatus: 'running', startedAtMs: baseNow + 2 }, 'completed', baseNow + 3, null, {
        text: '好的，后续统一使用 pnpm。', attachments: [],
      })
      recordHumanMemoryMessage(db, memMsg.id)
      const pendingMem = claimReview(db, primaryId, baseNow + 4, 'consolidate')!
      finishReview(db, pendingMem, [{ op: 'add', bucket: 'user', category: 'preference', factKey: 'pkg_manager', content: '包管理器偏好使用 pnpm' }], baseNow + 4, text => text)

      const primaryMessages: MessageV2[] = []
      const autoReplies: Array<{ turn: TurnV2; message: MessageV2 }> = []
      const publishedThreads: string[] = []
      const prompts: Array<{ tier: 'hydrogen' | 'neon'; prompt: string }> = []
      let stage1Outcome = { route: 'silent', category: 'none', summary: '中间步骤完成', reason: '无需打扰' }
      let stage2Outcome = { decision: 'reply', replyText: '请使用 pnpm 执行安装和构建。', reason: '依据记忆偏好包管理器使用 pnpm' }

      const shutdown = new AbortController()
      const supervisor = createSubsessionSupervisor({
        db, sessionId: primaryId, events, shutdown: shutdown.signal,
        channel: fakeChannel(async (tier, prompt) => {
          prompts.push({ tier, prompt })
          if (tier === 'hydrogen') return { outcome: 'ok', text: JSON.stringify(stage1Outcome) }
          return { outcome: 'ok', text: JSON.stringify(stage2Outcome) }
        }),
        onAdmittedAutoReply: (item) => autoReplies.push(item),
        onPrimaryMessage: (msg) => primaryMessages.push(msg),
        onThreadPublished: (id) => publishedThreads.push(id),
      })

      try {
        // 1. Silent route
        const turn1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 10)!
        completeTask(db, turn1, 'completed', baseNow + 11, null, { text: '已读取 package.json。', attachments: [] })
        supervisor.wake()
        await expect.poll(() => db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(turn1.id)?.status)
          .toBe('silent')
        expect(primaryMessages).toHaveLength(0)
        expect(autoReplies).toHaveLength(0)

        // 2. Milestone notify_user route
        const user2 = admitTaskThreadMessage(db, threadId, { localId: 'u2', text: '继续检查' }, { ...options, now: baseNow + 20 })
        if (user2.result !== 'created') throw new Error(user2.result)
        const turn2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 21)!
        stage1Outcome = { route: 'notify_user', category: 'milestone', summary: '全部 12 项单测已修复并通过', reason: '阶段性交付待验收' }
        completeTask(db, turn2, 'completed', baseNow + 22, null, { text: '12 项测试已修复并通过，请验收。', attachments: [] })
        supervisor.wake()
        await expect.poll(() => primaryMessages.length).toBe(1)
        expect(primaryMessages[0]?.threadCheckin).toMatchObject({
          threadSessionId: threadId,
          category: 'milestone',
          summary: '全部 12 项单测已修复并通过',
          resolvedAtMs: null,
        })

        // 3. Auto-reply route (Stage 1 -> Stage 2)
        const user3 = admitTaskThreadMessage(db, threadId, { localId: 'u3', text: '跑一下构建' }, { ...options, now: baseNow + 30 })
        if (user3.result !== 'created') throw new Error(user3.result)
        // Human message auto-resolves prior open checkin!
        expect(listMessagesV2(db, primaryId, { limit: 20 }).find((m) => m.id === primaryMessages[0]!.id)?.threadCheckin?.resolvedReason)
          .toBe('replied')

        const turn3 = claimTask(db, primaryId, 'worker', epoch, baseNow + 31)!
        const ledgerBefore = db.prepare('SELECT count(*) AS count FROM memory_distillation').get()
        stage1Outcome = { route: 'auto_reply_candidate', category: 'question', summary: '询问使用 pnpm 还是 npm', reason: '可能可由记忆回答' }
        completeTask(db, turn3, 'completed', baseNow + 32, null, { text: '请问包管理器用 pnpm 还是 npm？', attachments: [] })
        supervisor.wake()

        await expect.poll(() => autoReplies.length).toBe(1)
        const ar = autoReplies[0]!
        expect(ar.message.role).toBe('system')
        expect(ar.message.kind).toBeUndefined()
        expect(ar.message.autoReply).toEqual({
          sourceTurnId: turn3.id,
          reason: '依据记忆偏好包管理器使用 pnpm',
        })
        expect(ar.turn.source).toBe('worker')
        expect(ar.turn.userMessageId).toBe(ar.message.id)
        expect(publishedThreads).toContain(threadId)
        expect(db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId))
          .toEqual({ consecutive_auto_replies: 1 })
        // Only authenticated human messages enter the ledger.
        expect(db.prepare('SELECT count(*) AS count FROM memory_distillation WHERE source_user_message_id = ?').get(ar.message.id)).toEqual({ count: 0 })
        expect(db.prepare('SELECT count(*) AS count FROM memory_distillation').get()).toEqual(ledgerBefore)

        // Verify Stage 2 prompt received userMemory full text and recentPrimaryExchanges
        const neonPrompt = prompts.find((p) => p.tier === 'neon')!.prompt
        expect(neonPrompt).toContain('<user_fact data_only="true">[user ')
        expect(neonPrompt).toMatch(/- \[u[0-9]+\] 包管理器偏好使用 pnpm/u)
        expect(neonPrompt).toContain('[memory 0/7168B (0%)]')
        expect(neonPrompt).toContain('这个项目统一用 pnpm，不要用 npm')

        // Verify workerPrompt & workerDelta trust boundary for the auto-reply turn!
        const files = createAttachmentStore(db, dir)
        const claimedAr = claimTask(db, primaryId, 'worker', epoch, baseNow + 40)!
        expect(claimedAr.id).toBe(ar.turn.id)
        const context = readTaskContext(db, claimedAr)
        const input = readTurnInput(db, claimedAr.id)
        const coldBlocks = await workerPrompt(db, dir, files, claimedAr, input, claimedAr.id)
        const coldJson = JSON.stringify(coldBlocks)
        expect(coldJson).toContain('<primary_assistant_reply advisory=\\"true\\" automated=\\"true\\"')
        expect(coldJson).not.toContain('<authenticated_origin_user_request>')
        expect(coldJson).not.toContain('认证用户消息')

        const deltaBlocks = await workerDelta(db, files, claimedAr, context, input, dir, claimedAr.id, ar.message.seq)
        const deltaJson = JSON.stringify(deltaBlocks)
        expect(deltaJson).toContain('<primary_assistant_reply advisory=\\"true\\" automated=\\"true\\"')
        expect(deltaJson).not.toContain('<authenticated_origin_user_request>')
        expect(deltaJson).not.toContain('认证用户消息')
      } finally {
        await supervisor.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces the 2-reply cap, resets on human input, and preserves <primary_assistant_reply> across steer and history', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options, events } = setupSupervisorTest(db)
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-sup-cap-'))
    try {
      const files = createAttachmentStore(db, dir)
      let neonCalls = 0
      const primaryMessages: MessageV2[] = []
      const autoReplies: Array<{ turn: TurnV2; message: MessageV2 }> = []
      const supervisor = createSubsessionSupervisor({
        db, sessionId: primaryId, events, shutdown: new AbortController().signal,
        channel: fakeChannel(async (tier) => {
          if (tier === 'hydrogen') {
            return { outcome: 'ok', text: JSON.stringify({ route: 'auto_reply_candidate', category: 'question', summary: '继续确认选项', reason: '等待回应' }) }
          }
          neonCalls++
          return { outcome: 'ok', text: JSON.stringify({ decision: 'reply', replyText: `自动代回第 ${neonCalls} 次`, reason: '依据既有约定' }) }
        }),
        onAdmittedAutoReply: (item) => autoReplies.push(item),
        onPrimaryMessage: (msg) => primaryMessages.push(msg),
        onThreadPublished: () => {},
      })

      try {
        // Round 1 -> auto_reply #1
        const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
        completeTask(db, t1, 'completed', baseNow + 2, null, { text: '问题 1？', attachments: [] })
        supervisor.wake()
        await expect.poll(() => autoReplies.length).toBe(1)

        // Round 2 -> auto_reply #2 (count reaches 2)
        const t2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 3)!
        completeTask(db, t2, 'completed', baseNow + 4, null, { text: '问题 2？', attachments: [] })
        supervisor.wake()
        await expect.poll(() => autoReplies.length).toBe(2)
        expect(neonCalls).toBe(2)
        expect(db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId))
          .toEqual({ consecutive_auto_replies: 2 })

        // Verify transcript & compact history include auto_reply with correct provenance
        const transcript = threadTranscript(db, threadId, 20, undefined, false, true)
        expect(transcript.filter((m) => m.provenance === 'auto_reply')).toHaveLength(1) // first auto_reply's turn t2 completed

        // Round 3 -> consecutive >= 2 forces notify_user WITHOUT calling Neon!
        const t3 = claimTask(db, primaryId, 'worker', epoch, baseNow + 5)!
        // Test steer on top of auto-reply turn t3 before completing t3!
        const steerRes = beginCancellation(db, threadId, t3.id, t3.generation, baseNow + 6, '改用方案 B')
        expect(steerRes).toBeTruthy()
        const steered = settleCancellation(db, steerRes!.task, baseNow + 7, epoch, true)
        expect(steered?.successor).toBeDefined()
        const t3Next = claimTask(db, primaryId, 'worker', epoch, baseNow + 8)!
        expect(t3Next.userMessageId).toBe(autoReplies[1]!.message.id)
        const steeredBlocks = await workerPrompt(db, dir, files, t3Next, readTurnInput(db, t3Next.id), t3Next.id)
        expect(JSON.stringify(steeredBlocks)).toContain('<primary_assistant_reply')
        expect(JSON.stringify(steeredBlocks)).not.toContain('<authenticated_origin_user_request>')

        completeTask(db, t3Next, 'completed', baseNow + 9, null, { text: '问题 3？', attachments: [] })
        supervisor.wake()
        await expect.poll(() => primaryMessages.length).toBe(1)
        expect(neonCalls).toBe(2) // Neon was NOT called for the 3rd round!

        // freezeHistory and readThreadCompactHistory include settled auto-replies
        expect(readThreadCompactHistory(db, threadId, 100).messages.some((m) => m.text.includes('自动代回第 1 次'))).toBe(true)

        // Human message resets counter to 0 and resolves open checkin
        const human = admitTaskThreadMessage(db, threadId, { localId: 'human-reset', text: '我来拍板：选 B' }, { ...options, now: baseNow + 10 })
        if (human.result !== 'created') throw new Error(human.result)
        expect(human.resolvedCheckins?.resolvedReason).toBe('replied')
        expect(db.prepare('SELECT consecutive_auto_replies FROM task_threads WHERE session_id = ?').get(threadId))
          .toEqual({ consecutive_auto_replies: 0 })
        const frozen = freezeHistory(db, human.turn, undefined)
        expect(frozen.history.some((m) => m.text.includes('自动代回第 2 次'))).toBe(true)
      } finally {
        await supervisor.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scrubs secrets via withRedactor, escalates when vault is locked, and forces blocker on unknown operations', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options, events } = setupSupervisorTest(db)
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-sup-vault-'))
    try {
      const keysPath = join(dir, 'vault.keys')
      writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o640 })
      const vault = createVaultStore(dir, keysPath)
      const secretVal = 'sk_live_super_secret_987654321'
      vault.write({ recordId: 'api-1', kind: 'mcp', bindingHash: createHash('sha256').update('api-1').digest('hex') }, Buffer.from(secretVal, 'utf8'), baseNow)

      const capturedPrompts: string[] = []
      const primaryMessages: MessageV2[] = []
      let neonCalled = false
      const supervisor = createSubsessionSupervisor({
        db, sessionId: primaryId, events, shutdown: new AbortController().signal,
        vault, credentials: ['gateway_secret_tok'],
        channel: fakeChannel(async (tier, prompt) => {
          capturedPrompts.push(prompt)
          if (tier === 'neon') {
            neonCalled = true
            return { outcome: 'ok', text: JSON.stringify({ decision: 'reply', replyText: 'should not happen', reason: 'locked' }) }
          }
          return {
            outcome: 'ok',
            text: JSON.stringify({
              route: 'auto_reply_candidate',
              category: 'question',
              summary: `需要处理 Bearer secret_bearer_xyz 和 ${secretVal}`,
              reason: '测试脱敏',
            }),
          }
        }),
        onAdmittedAutoReply: () => {},
        onPrimaryMessage: (msg) => primaryMessages.push(msg),
        onThreadPublished: () => {},
      })

      try {
        // Turn 1: unknown operation receipt forces blocker without calling Stage 1 or Stage 2
        const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
        recordOperation(db, t1, 'call-1', 'https://api.example.com/write', 'dispatched_unknown', baseNow + 1)
        completeTask(db, t1, 'interrupted_unknown', baseNow + 2, '执行中断')
        supervisor.wake()
        await expect.poll(() => primaryMessages.length).toBe(1)
        expect(primaryMessages[0]?.threadCheckin?.category).toBe('blocker')
        expect(capturedPrompts).toHaveLength(0)

        // Turn 2: ready vault scrubs secretVal & gateway_secret_tok from prompt; lock vault before Turn 2 -> escalates!
        const u2 = admitTaskThreadMessage(db, threadId, { localId: 'u-sec', text: `请检查 ${secretVal} 和 gateway_secret_tok` }, { ...options, now: baseNow + 3 })
        if (u2.result !== 'created') throw new Error(u2.result)
        const t2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 4)!
        // Corrupt key file so vault enters 'locked' state
        writeFileSync(keysPath, 'not-valid-json')
        expect(vault.status().status).toBe('locked')

        completeTask(db, t2, 'completed', baseNow + 5, null, { text: `遇到 Bearer abc.123 和 ${secretVal}`, attachments: [] })
        supervisor.wake()
        await expect.poll(() => primaryMessages.length).toBe(2)
        expect(neonCalled).toBe(false)
        expect(capturedPrompts[0]).not.toContain('gateway_secret_tok')
        expect(capturedPrompts[0]).not.toContain('Bearer abc.123')
        expect(primaryMessages[1]?.threadCheckin?.summary).not.toContain('secret_bearer_xyz')
      } finally {
        await supervisor.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps role=system kind=NULL intact on subsequent failure notice and preserves latest_preview', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupSupervisorTest(db)
    const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    completeTask(db, t1, 'completed', baseNow + 2, null, { text: '前置完成输出', attachments: [] })
    const previewBefore = findTaskThread(db, threadId, primaryId)!.latestPreview

    // Enqueue supervisor job & claim + commit auto-reply
    transaction(db, () => {
      enqueueSupervisorJobInTransaction(db, {
        sourceTurnId: t1.id, threadSessionId: threadId, sourceStatus: 'completed', sourceReason: null, now: baseNow + 3,
      })
    })
    expect(claimNextSupervisorJob(db, primaryId, baseNow + 3)?.sourceTurnId).toBe(t1.id)
    const autoReplyRes = commitSupervisorAutoReply(db, {
      sourceTurnId: t1.id, primarySessionId: primaryId, threadSessionId: threadId,
      replyText: '主助理代回正文，不应被失败通知覆盖', reason: '依据记忆',
      expectedPrivacyRevision: workerMemoryPrivacyRevision(db),
      now: baseNow + 4,
    })!
    expect(autoReplyRes.declined).toBe(false)
    if (autoReplyRes.declined) throw new Error('expected accepted auto reply')
    expect(findTaskThread(db, threadId, primaryId)!.latestPreview).toBe(previewBefore)
    expect(isAutoReplyMessage(db, autoReplyRes.message.id)?.replyText).toBe('主助理代回正文，不应被失败通知覆盖')

    // Fail the auto-reply turn -> systemNotice() must create a separate system_notice and keep autoReply text untouched
    const t2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 5)!
    expect(t2.id).toBe(autoReplyRes.turn.id)
    const failed = completeTask(db, t2, 'failed', baseNow + 6, '连接上游失败')!
    expect(failed.message?.kind).toBe('system_notice')
    expect(failed.message?.id).not.toBe(autoReplyRes.message.id)
    const messages = listMessagesV2(db, threadId, { limit: 20 })
    expect(messages.find((m) => m.id === autoReplyRes.message.id)?.text).toBe('主助理代回正文，不应被失败通知覆盖')
    expect(events.isViewingSession(threadId)).toBe(false)
  })

  it('suppresses when actively viewing, deduplicates by source_turn_id, recovers running jobs, and resolves checkins on view', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options, events } = setupSupervisorTest(db)

    // 1. Active viewing suppression
    let stage1Calls = 0
    const primaryMessages: MessageV2[] = []
    const shutdown = new AbortController()
    const supervisor = createSubsessionSupervisor({
      db, sessionId: primaryId, events, shutdown: shutdown.signal,
      channel: fakeChannel(async () => {
        stage1Calls++
        return { outcome: 'ok', text: JSON.stringify({ route: 'notify_user', category: 'question', summary: '需要回答', reason: 'test' }) }
      }),
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: (msg) => {
        primaryMessages.push(msg)
        events.persistent({ type: 'message.created', message: msg })
      },
      onThreadPublished: () => {},
    })

    const framesV4: unknown[] = []
    const framesV3: unknown[] = []
    const sub4 = events.subscribe((f) => framesV4.push(f), 'active', () => true, 2, 4, threadId)
    const sub3 = events.subscribe((f) => framesV3.push(f), 'active', () => true, 2, 3, null)

    try {
      const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
      completeTask(db, t1, 'completed', baseNow + 2, null, { text: '请问？', attachments: [] })
      supervisor.wake()
      await expect.poll(() => db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t1.id)?.status)
        .toBe('suppressed')
      expect(stage1Calls).toBe(0)

      // 2. Switch away from thread -> supervisor creates checkin card -> switch back -> auto-resolves as 'viewed'
      sub4.update('active', primaryId)
      const u2 = admitTaskThreadMessage(db, threadId, { localId: 'u2', text: '继续' }, { ...options, now: baseNow + 3 })
      if (u2.result !== 'created') throw new Error(u2.result)
      const t2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 4)!
      completeTask(db, t2, 'completed', baseNow + 5, null, { text: '等待确认', attachments: [] })
      supervisor.wake()
      await expect.poll(() => primaryMessages.length).toBe(1)

      // Idempotency: re-enqueuing same source_turn_id or re-committing does nothing
      expect(transaction(db, () => enqueueSupervisorJobInTransaction(db, {
        sourceTurnId: t2.id, threadSessionId: threadId, sourceStatus: 'completed', sourceReason: null, now: baseNow + 6,
      }))).toBe(false)
      expect(commitSupervisorCheckin(db, {
        sourceTurnId: t2.id, primarySessionId: primaryId, threadSessionId: threadId,
        category: 'question', summary: '重复', plainText: '重复', now: baseNow + 6,
      })).toBeUndefined()

      // Switch active session to threadId -> emits task_thread.checkin_resolved ONLY to level 4!
      sub4.update('active', threadId)
      const resolvedFrame = framesV4.find((f) => (f as { type: string }).type === 'task_thread.checkin_resolved')
      expect(resolvedFrame).toMatchObject({
        type: 'task_thread.checkin_resolved',
        primarySessionId: primaryId,
        threadSessionId: threadId,
        messageIds: [primaryMessages[0]!.id],
        resolvedReason: 'viewed',
      })
      expect(framesV3.some((f) => (f as { type: string }).type === 'task_thread.checkin_resolved')).toBe(false)
      // Level 3 message.created must strip threadCheckin
      const v3CheckinMsg = framesV3.find((f) => (f as { type: string }).type === 'message.created') as { message: MessageV2 }
      expect('threadCheckin' in v3CheckinMsg.message).toBe(false)
    } finally {
      sub4.close()
      sub3.close()
      await supervisor.close()
    }
  })

  it('resets running jobs on startup, keeps preempted job pending on shutdown, and enriches Router directory & v3/v4 projections', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, options, events } = setupSupervisorTest(db)
    const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    completeTask(db, t1, 'completed', baseNow + 2, null, { text: '完成初版', attachments: [] })

    // Simulate crash mid-running
    db.prepare("UPDATE task_thread_supervisor_jobs SET status = 'running' WHERE source_turn_id = ?").run(t1.id)
    expect(resetRunningSupervisorJobs(db, baseNow + 3)).toBe(1)
    expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t1.id)).toEqual({ status: 'pending' })

    // Preempt + shutdown leaves job 'pending' without spurious blocker
    const shutdown = new AbortController()
    const startedInfer = Promise.withResolvers<void>()
    const supShutdown = createSubsessionSupervisor({
      db, sessionId: primaryId, events, shutdown: shutdown.signal,
      channel: fakeChannel(async (_tier, _prompt, sig) => {
        startedInfer.resolve()
        await new Promise<void>((resolve) => {
          if (sig.aborted) resolve()
          else sig.addEventListener('abort', () => resolve(), { once: true })
        })
        return { outcome: 'preempted' }
      }),
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: () => { throw new Error('must not emit spurious card on shutdown') },
      onThreadPublished: () => {},
    })
    supShutdown.wake()
    await startedInfer.promise
    shutdown.abort('shutdown')
    await supShutdown.close()
    expect(db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(t1.id)).toEqual({ status: 'pending' })

    // Now run fresh supervisor to produce a checkin card and verify Router directory + Workbench level 3 vs 4 projection
    const primaryMessages: MessageV2[] = []
    const supLive = createSubsessionSupervisor({
      db, sessionId: primaryId, events, shutdown: new AbortController().signal,
      channel: fakeChannel(async () => ({
        outcome: 'ok',
        text: JSON.stringify({ route: 'notify_user', category: 'decision', summary: '选择 REST 还是 GraphQL', reason: '架构拍板' }),
      })),
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: (m) => primaryMessages.push(m),
      onThreadPublished: () => {},
    })
    try {
      supLive.wake()
      await expect.poll(() => primaryMessages.length).toBe(1)
    } finally {
      await supLive.close()
    }

    // Check routerDirectory & routerSessionPrompt & routerPrompt enrichment
    const userPrimary = insertTimelineMessage(db, {
      id: 'p-u1', sessionId: primaryId, turnId: null, localId: null,
      role: 'user', text: '那个子任务卡在哪？', createdAtMs: baseNow + 10, attachments: [],
    })
    const routerTurn = insertTask(db, {
      sessionId: primaryId, userMessageId: userPrimary.id, source: 'router', title: '问答',
      inputWatermarkSeq: userPrimary.seq, memoryRevision: 1, runEpoch: epoch, now: baseNow + 10,
    })
    const routerContext = readTaskContext(db, routerTurn)
    const routerProj = projectRouterInput(db, routerTurn, routerContext, readRouterSession(db, primaryId), baseNow + 10)
    const dirEntries = routerDirectory(db, primaryId, userPrimary.seq, baseNow + 10)
    expect(dirEntries).toContainEqual(expect.objectContaining({
      id: threadId,
      pendingCheckin: { category: 'decision', summary: '选择 REST 还是 GraphQL', viewed: false },
    }))
    const sessBlocks = await routerSessionPrompt({
      snapshot: routerContext,
      material: routerProj.material(true),
      sessionId: primaryId,
      seed: true,
      controlTargets: [],
      recall: false,
    })
    expect(JSON.stringify(sessBlocks)).toContain('选择 REST 还是 GraphQL')

    const statelessBlocks = await routerPrompt(
      routerContext,
      undefined, [], userPrimary.text, false, [],
      [findTaskThread(db, threadId, primaryId)!], [], undefined,
      new Map([[threadId, { pendingCheckin: { category: 'decision', summary: '选择 REST 还是 GraphQL', viewed: false } }]]),
    )
    expect(JSON.stringify(statelessBlocks)).toContain('待用户介入 · decision')

    // Workbench level 3 vs level 4 compatibility
    const wb = createWorkbench({
      db, sessionId: primaryId, epoch,
      attachments: createAttachmentStore(db, mkdtempSync(join(tmpdir(), 'hachimi-wb-'))),
      attachmentsEnabled: true, desktopEnabled: false, desktopAutomationEnabled: false,
      vaultStatus: () => 'unconfigured', events,
      primary: { workerSlots: 2, routerEnabled: false, config: () => ({ routingMode: 'auto', model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null }), post: () => { throw new Error('unused') }, stop: () => { throw new Error('unused') } } as never,
    })
    const b4 = wb.bootstrap(50, 20, 4)
    expect(b4.taskThreadsLevel).toBe(4)
    expect(b4.tailMessages.find((m) => m.id === primaryMessages[0]!.id)?.threadCheckin).toBeDefined()
    const b3 = wb.bootstrap(50, 20, 3)
    expect('taskThreadsLevel' in b3).toBe(false)
    expect('threadCheckin' in b3.tailMessages.find((m) => m.id === primaryMessages[0]!.id)!).toBe(false)
    void options
  })
})

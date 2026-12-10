import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectTurnV1, taskThreadCheckinMetaSchema, type MessageV2, type PermissionRequest, type WsFrameV2 } from '@hachimi/protocol'
import { describe, expect, it, vi } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { cancelPendingForTurn, createPermissionWithOutbox, expireOverduePermissions, resolvePermissionAtomic } from '../src/db/permissions.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { listMessagesV2 } from '../src/db/sessions.ts'
import {
  commitPermissionNotice, commitSupervisorCheckin, listThreadSupervisorDirectorySummary,
} from '../src/db/subsession-supervisor.ts'
import { enqueueSupervisorJobInTransaction, readCheckinMetadata } from '../src/db/subsession-supervisor-meta.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createMemoryBudget, gatewayReserveBytes, routerReserveBytes, workerStartupPeakBytes, workerSteadyBytes } from '../src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryOrchestrator } from '../src/services/primary-orchestrator.ts'
import { createSubsessionSupervisor } from '../src/services/subsession-supervisor.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { expectLatestSchema, removeAmbientSchema } from './support/schema.ts'

const baseNow = 1_700_000_000_000
const oneWorker = workerStartupPeakBytes + workerSteadyBytes

function setupThread(db: ReturnType<typeof openDatabase>, options?: { title?: string; cwd?: string; branchLabel?: string }) {
  const primaryId = initializePrimary(db, baseNow)
  const epoch = randomUUID()
  const created = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
    localId: randomUUID(),
    text: '排查构建失败问题',
    title: options?.title ?? '构建修复',
    cwd: options?.cwd ?? '/projects/demo-repo',
  }, { now: baseNow, runEpoch: epoch, maxPromptBytes }, { key: 'client:' + randomUUID(), branchLabel: options?.branchLabel ?? 'main' }))
  if (created.result !== 'created') throw new Error(created.result)
  const threadId = created.taskThread.sessionId
  const events = createGatewayEvents()
  return { primaryId, threadId, epoch, events, anchorMessage: created.anchor }
}

function createPendingPermission(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  turnId: string,
  epoch: string,
  now = Date.now(),
  overrides?: Partial<Pick<PermissionRequest, 'action' | 'targetSummary' | 'expiresAtMs'>>,
) {
  const created = createPermissionWithOutbox(db, {
    id: randomUUID(),
    sessionId,
    turnId,
    toolCallId: randomUUID(),
    action: overrides?.action ?? '运行测试命令',
    targetSummary: overrides?.targetSummary ?? 'pnpm test',
    options: [
      { optionId: 'allow_once', kind: 'allow_once' },
      { optionId: 'reject_once', kind: 'reject_once' },
    ],
    status: 'pending',
    createdAtMs: now,
    expiresAtMs: overrides?.expiresAtMs ?? now + 60_000,
    runEpoch: epoch,
  })
  if (!created) throw new Error('expected pending permission')
  return created
}

describe('subsession permission notices (v35)', () => {
  it('migrates fresh and v34 DBs to v35, survives reopen & FK checks, and rolls back cleanly in removeAmbientSchema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-v35-migrate-'))
    const dbPath = join(dir, 'hachimi.sqlite')
    try {
      {
        using fresh = openDatabase(':memory:')
        expectLatestSchema(fresh)
        expect(fresh.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_thread_permission_notices'").get())
          .toEqual({ name: 'task_thread_permission_notices' })
      }
      let primaryId = ''
      let threadId = ''
      let noticeMsgId = ''
      {
        using v34 = openDatabase(dbPath, 34)
        expect(v34.prepare('PRAGMA user_version').get()).toEqual({ user_version: 34 })
        expect(v34.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_thread_permission_notices'").get())
          .toBeUndefined()
        const setup = setupThread(v34)
        primaryId = setup.primaryId
        threadId = setup.threadId
      }
      {
        using v35 = openDatabase(dbPath)
        expectLatestSchema(v35)
        expect(v35.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
        const row = v35.prepare('SELECT run_epoch FROM turns WHERE session_id = ? LIMIT 1').get(threadId)
        const turn = claimTask(v35, primaryId, 'worker', String(row!.run_epoch), baseNow + 1)!
        const now = Date.now()
        const perm = createPendingPermission(v35, threadId, turn.id, turn.runEpoch, now)
        const committed = commitPermissionNotice(v35, {
          permissionId: perm.id,
          primarySessionId: primaryId,
          threadSessionId: threadId,
          threadTitle: '构建修复',
          repoName: 'demo-repo',
          branchLabel: 'main',
          summary: '需要操作确认：运行测试命令',
          plainText: '子会话「构建修复」正在等待你的操作确认（运行测试命令），请进入子会话查看并确认。',
          viewedAtMs: null,
          now,
        })
        expect(committed?.message.threadCheckin).toMatchObject({
          threadSessionId: threadId,
          category: 'blocker',
          resolvedAtMs: null,
          resolvedReason: null,
        })
        noticeMsgId = committed!.message.id
      }
      {
        using reopened = openDatabase(dbPath)
        expectLatestSchema(reopened)
        expect(readCheckinMetadata(reopened, noticeMsgId)).toMatchObject({
          threadSessionId: threadId,
          category: 'blocker',
          resolvedAtMs: null,
          resolvedReason: null,
        })
        removeAmbientSchema(reopened)
        expect(reopened.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_thread_permission_notices'").get())
          .toBeUndefined()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates one primary system_notice per pending permission (idempotent), respects viewing state, and resolves independently', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupThread(db)
    const turn = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    const now = Date.now()

    const primaryMessages: MessageV2[] = []
    const frames: WsFrameV2[] = []
    const catchups: string[] = []
    const sub = events.subscribe((f) => { if (f.version === 2) frames.push(f) }, 'active', () => true, 2, 5, null)

    const supervisor = createSubsessionSupervisor({
      db,
      sessionId: primaryId,
      epoch,
      events,
      shutdown: new AbortController().signal,
      recordCatchup: (note) => catchups.push(note),
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: (m) => {
        primaryMessages.push(m)
        events.persistent({ type: 'message.created', message: m })
      },
      onThreadPublished: () => {},
    })

    try {
      // 1. Not viewing child -> pending notice has resolvedAtMs: null
      const p1 = createPendingPermission(db, threadId, turn.id, epoch, now, { action: '执行数据库迁移' })
      supervisor.permissionChanged(p1)
      // Duplicate pending publication is idempotent
      supervisor.permissionChanged(p1)

      expect(primaryMessages).toHaveLength(1)
      const msg1 = primaryMessages[0]!
      expect(msg1.role).toBe('system')
      expect(msg1.kind).toBe('system_notice')
      expect(msg1.turnId).toBeNull()
      expect(msg1.threadCheckin).toMatchObject({
        threadSessionId: threadId,
        threadTitle: '构建修复',
        category: 'blocker',
        summary: '需要操作确认：执行数据库迁移',
        repoName: 'demo-repo',
        branchLabel: 'main',
        resolvedAtMs: null,
        resolvedReason: null,
      })
      expect(catchups).toHaveLength(1)
      expect(catchups[0]).toContain('执行数据库迁移')

      // 2. Simultaneous second permission on the same turn while viewing child -> initialized with 'viewed'
      sub.update('active', threadId)
      const p2 = createPendingPermission(db, threadId, turn.id, epoch, now + 5, { action: '安装依赖包' })
      supervisor.permissionChanged(p2)

      expect(primaryMessages).toHaveLength(2)
      const msg2 = primaryMessages[1]!
      expect(msg2.threadCheckin).toMatchObject({
        threadSessionId: threadId,
        category: 'blocker',
        summary: '需要操作确认：安装依赖包',
        resolvedReason: 'viewed',
      })
      expect(msg2.threadCheckin?.resolvedAtMs).toEqual(expect.any(Number))
      // Switching view to threadId also transitioned p1 to 'viewed' via onSessionViewed
      expect(readCheckinMetadata(db, msg1.id)?.resolvedReason).toBe('viewed')
      expect(frames).toContainEqual(expect.objectContaining({
        type: 'task_thread.checkin_resolved',
        primarySessionId: primaryId,
        threadSessionId: threadId,
        messageIds: [msg1.id],
        resolvedReason: 'viewed',
      }))

      // 3. Queuing a normal human chat message in child does NOT mark pending permissions as 'replied'
      const humanMsg = admitTaskThreadMessage(db, threadId, { localId: 'u-chat', text: '我来看一下进度' }, {
        now: now + 10, runEpoch: epoch, maxPromptBytes,
      })
      expect(humanMsg.result).toBe('created')
      expect(readCheckinMetadata(db, msg1.id)?.resolvedReason).toBe('viewed')
      expect(readCheckinMetadata(db, msg2.id)?.resolvedReason).toBe('viewed')

      // 4. Approve p1 -> resolves msg1 to 'replied' without affecting p2, and notifies warm Router catchup
      const res1 = resolvePermissionAtomic(db, p1.id, { outcome: 'selected', optionId: 'allow_once' }, now + 20, epoch)
      if (res1.result !== 'resolved') throw new Error(res1.result)
      supervisor.permissionChanged(res1.permission)
      expect(readCheckinMetadata(db, msg1.id)).toMatchObject({ resolvedAtMs: now + 20, resolvedReason: 'replied' })
      expect(readCheckinMetadata(db, msg2.id)?.resolvedReason).toBe('viewed')
      expect(catchups.at(-1)).toContain('已处理')
      expect(frames).toContainEqual(expect.objectContaining({
        type: 'task_thread.checkin_resolved',
        messageIds: [msg1.id],
        resolvedAtMs: now + 20,
        resolvedReason: 'replied',
      }))

      // 5. Reject p2 -> resolves msg2 to 'replied'
      const res2 = resolvePermissionAtomic(db, p2.id, { outcome: 'selected', optionId: 'reject_once' }, now + 30, epoch)
      if (res2.result !== 'resolved') throw new Error(res2.result)
      supervisor.permissionChanged(res2.permission)
      expect(readCheckinMetadata(db, msg2.id)).toMatchObject({ resolvedAtMs: now + 30, resolvedReason: 'replied' })

      // 6. Terminal turn supervisor checkin on a clean turn commits independently without colliding with permission notices
      completeTask(db, turn, 'completed', now + 40, null, { text: '中间输出', attachments: [] })
      const tQueued = claimTask(db, primaryId, 'worker', epoch, now + 41)!
      const p3 = createPendingPermission(db, threadId, tQueued.id, epoch, now + 42, { action: '独立权限' })
      supervisor.permissionChanged(p3)
      const res3 = resolvePermissionAtomic(db, p3.id, { outcome: 'selected', optionId: 'allow_once' }, now + 43, epoch)
      if (res3.result !== 'resolved') throw new Error(res3.result)
      supervisor.permissionChanged(res3.permission)
      completeTask(db, tQueued, 'completed', now + 44, null, { text: '已完成全部检查，请确认。', attachments: [] })
      enqueueSupervisorJobInTransaction(db, {
        sourceTurnId: tQueued.id,
        threadSessionId: threadId,
        sourceStatus: 'completed',
        sourceReason: null,
        now: now + 44,
      })
      db.prepare("UPDATE task_thread_supervisor_jobs SET status = 'running' WHERE source_turn_id = ?").run(tQueued.id)
      const checkin = commitSupervisorCheckin(db, {
        sourceTurnId: tQueued.id,
        primarySessionId: primaryId,
        threadSessionId: threadId,
        category: 'milestone',
        summary: '已完成全部检查',
        plainText: '子会话「构建修复」已完成全部检查，请确认。',
        now: now + 45,
      })
      expect(checkin?.suppressed).toBe(false)
      expect(checkin?.message?.id).not.toBe(msg1.id)
      expect(checkin?.message?.id).not.toBe(msg2.id)
    } finally {
      sub.close()
      await supervisor.close()
    }
  })

  it('resolves notices to cancelled on cancel, expire, or turn cancellation, and emits WS frames', async () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch, events } = setupThread(db)
    const turn = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    const now = Date.now()
    const frames: WsFrameV2[] = []
    const sub = events.subscribe((f) => { if (f.version === 2) frames.push(f) }, 'active', () => true, 2, 5, null)

    const supervisor = createSubsessionSupervisor({
      db,
      sessionId: primaryId,
      epoch,
      events,
      shutdown: new AbortController().signal,
      onAdmittedAutoReply: () => {},
      onPrimaryMessage: (m) => events.persistent({ type: 'message.created', message: m }),
      onThreadPublished: () => {},
    })

    try {
      // Cancel path
      const pCancel = createPendingPermission(db, threadId, turn.id, epoch, now, { action: '取消操作测试' })
      supervisor.permissionChanged(pCancel)
      const cancelled = resolvePermissionAtomic(db, pCancel.id, { outcome: 'cancelled' }, now + 10, epoch)
      if (cancelled.result !== 'resolved') throw new Error(cancelled.result)
      supervisor.permissionChanged(cancelled.permission)
      const cancelMsg = listMessagesV2(db, primaryId, { limit: 20 }).find((m) => m.text.includes('取消操作测试'))!
      expect(readCheckinMetadata(db, cancelMsg.id)).toMatchObject({ resolvedAtMs: now + 10, resolvedReason: 'cancelled' })
      expect(frames).toContainEqual(expect.objectContaining({
        type: 'task_thread.checkin_resolved',
        messageIds: [cancelMsg.id],
        resolvedReason: 'cancelled',
      }))

      // Expire path
      const pExpire = createPendingPermission(db, threadId, turn.id, epoch, now, {
        action: '超时操作测试',
        expiresAtMs: now + 50,
      })
      supervisor.permissionChanged(pExpire)
      const [expired] = expireOverduePermissions(db, now + 100, epoch)
      expect(expired?.id).toBe(pExpire.id)
      supervisor.permissionChanged(expired!)
      const expireMsg = listMessagesV2(db, primaryId, { limit: 20 }).find((m) => m.text.includes('超时操作测试'))!
      expect(readCheckinMetadata(db, expireMsg.id)).toMatchObject({ resolvedAtMs: now + 100, resolvedReason: 'cancelled' })

      // Turn-cancel path
      const pTurnCancel = createPendingPermission(db, threadId, turn.id, epoch, now + 150, { action: '任务终止测试' })
      supervisor.permissionChanged(pTurnCancel)
      const turnCancelled = cancelPendingForTurn(db, turn.id, now + 160)
      expect(turnCancelled).toHaveLength(1)
      supervisor.permissionChanged(turnCancelled[0]!)
      const turnCancelMsg = listMessagesV2(db, primaryId, { limit: 20 }).find((m) => m.text.includes('任务终止测试'))!
      expect(readCheckinMetadata(db, turnCancelMsg.id)).toMatchObject({ resolvedAtMs: now + 160, resolvedReason: 'cancelled' })
    } finally {
      sub.close()
      await supervisor.close()
    }
  })

  it('redacts secrets across title, repo, branch, and action, never leaks targetSummary, and clamps oversized fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-perm-redact-'))
    try {
      using db = openDatabase(':memory:')
      const secret = 'test-bearer-credential-987654321'
      const longRepo = `repo-${secret}-` + 'very-long-repository-name-'.repeat(8)
      const { primaryId, threadId, epoch, events } = setupThread(db, {
        title: `标题含密 ${secret}`,
        cwd: `/projects/${longRepo}`,
        branchLabel: `feat/${secret}`,
      })
      const vault = createVaultStore(join(dir, 'vault.json'), randomBytes(32).toString('hex'))
      const turn = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
      const now = Date.now()
      const primaryMessages: MessageV2[] = []
      const catchups: string[] = []

      const supervisor = createSubsessionSupervisor({
        db,
        sessionId: primaryId,
        epoch,
        events,
        shutdown: new AbortController().signal,
        vault,
        credentials: [`Bearer ${secret}`],
        recordCatchup: (note) => catchups.push(note),
        onAdmittedAutoReply: () => {},
        onPrimaryMessage: (m) => primaryMessages.push(m),
        onThreadPublished: () => {},
      })

      try {
        const perm = createPendingPermission(db, threadId, turn.id, epoch, now, {
          action: `执行命令\nBearer ${secret}\n` + 'x'.repeat(200),
          targetSummary: JSON.stringify({ secretToken: 'RAW_BROKER_SECRET_DO_NOT_LEAK', body: 'multiline\npayload' }),
        })
        supervisor.permissionChanged(perm)

        expect(primaryMessages).toHaveLength(1)
        const msg = primaryMessages[0]!
        expect(msg.text).not.toContain('RAW_BROKER_SECRET_DO_NOT_LEAK')
        expect(msg.text).not.toContain(secret)
        expect(msg.threadCheckin?.summary).not.toContain('RAW_BROKER_SECRET_DO_NOT_LEAK')
        expect(msg.threadCheckin?.summary).not.toContain(secret)
        expect(msg.threadCheckin?.summary).not.toContain('\n')
        expect(msg.threadCheckin?.threadTitle).not.toContain(secret)
        expect(msg.threadCheckin?.repoName).not.toContain(secret)
        expect(msg.threadCheckin?.branchLabel).not.toContain(secret)
        expect(catchups[0]).not.toContain('RAW_BROKER_SECRET_DO_NOT_LEAK')
        expect(catchups[0]).not.toContain(secret)

        // DB readback preserves full redaction across every threadCheckin display field
        const hydrated = readCheckinMetadata(db, msg.id)!
        expect(hydrated.threadTitle).not.toContain(secret)
        expect(hydrated.repoName).not.toContain(secret)
        expect(hydrated.branchLabel).not.toContain(secret)

        // Schema bounds hold even for >160 char cwd basename, title, branchLabel, and summary
        const parsed = taskThreadCheckinMetaSchema.parse(hydrated)
        expect(parsed.repoName!.length).toBeLessThanOrEqual(160)
        expect(parsed.threadTitle.length).toBeLessThanOrEqual(160)
        expect(parsed.branchLabel!.length).toBeLessThanOrEqual(160)
        expect(parsed.summary.length).toBeLessThanOrEqual(160)
      } finally {
        await supervisor.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prioritizes live pending permission notices in directory summary and falls back once resolved', () => {
    using db = openDatabase(':memory:')
    const { primaryId, threadId, epoch } = setupThread(db)
    const t1 = claimTask(db, primaryId, 'worker', epoch, baseNow + 1)!
    completeTask(db, t1, 'completed', baseNow + 2, null, { text: '旧进展', attachments: [] })
    db.prepare("UPDATE task_thread_supervisor_jobs SET status = 'running' WHERE source_turn_id = ?").run(t1.id)
    commitSupervisorCheckin(db, {
      sourceTurnId: t1.id,
      primarySessionId: primaryId,
      threadSessionId: threadId,
      category: 'milestone',
      summary: '上一轮汇报已完成',
      plainText: '上一轮汇报已完成',
      now: baseNow + 3,
    })

    // Admit follow-up turn manually in running state while keeping old checkin unresolved or viewed
    const u2 = admitTaskThreadMessage(db, threadId, { localId: 'u2', text: '继续' }, {
      now: baseNow + 4, runEpoch: epoch, maxPromptBytes,
    })
    if (u2.result !== 'created') throw new Error(u2.result)
    // Re-insert an open supervisor checkin to simulate stale check-in alongside a live permission
    db.prepare('UPDATE task_thread_checkins SET resolved_at_ms = NULL, resolved_reason = NULL WHERE thread_session_id = ?')
      .run(threadId)

    const t2 = claimTask(db, primaryId, 'worker', epoch, baseNow + 5)!
    const now = Date.now()
    const perm = createPendingPermission(db, threadId, t2.id, epoch, now, { action: '修改系统配置' })
    commitPermissionNotice(db, {
      permissionId: perm.id,
      primarySessionId: primaryId,
      threadSessionId: threadId,
      threadTitle: '构建修复',
      repoName: 'demo-repo',
      branchLabel: 'main',
      summary: '需要操作确认：修改系统配置',
      plainText: '子会话「构建修复」正在等待你的操作确认（修改系统配置），请进入子会话查看并确认。',
      viewedAtMs: null,
      now,
    })

    // Query plan must drive from permission_pending index rather than scanning resolved notice history
    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT n.thread_session_id, n.summary, n.viewed_at_ms
      FROM permission_requests p
      CROSS JOIN task_thread_permission_notices n ON n.permission_id = p.id
      WHERE p.status = 'pending' AND p.expires_at_ms > ? AND n.primary_session_id = ?
      ORDER BY n.created_at_ms DESC, n.message_id DESC
    `).all(now, primaryId).map((r) => String(r.detail)).join('\n')
    expect(plan).toMatch(/USING (?:COVERING )?INDEX permission_(?:pending|turn)/u)
    expect(plan).toContain('permission_id=?')

    const summaryDuring = listThreadSupervisorDirectorySummary(db, primaryId).get(threadId)
    expect(summaryDuring?.pendingCheckin).toEqual({
      category: 'blocker',
      summary: '需要操作确认：修改系统配置',
      viewed: false,
    })

    // Resolving permission falls back to the open supervisor checkin
    resolvePermissionAtomic(db, perm.id, { outcome: 'selected', optionId: 'allow_once' }, now + 10, epoch)
    const summaryAfter = listThreadSupervisorDirectorySummary(db, primaryId).get(threadId)
    expect(summaryAfter?.pendingCheckin).toEqual({
      category: 'milestone',
      summary: '上一轮汇报已完成',
      viewed: false,
    })
  })

  it('isolates PermissionCoordinator from errors inside primary notice publication', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'hachimi-perm-fault-'))
    const db = openDatabase(':memory:')
    const controller = new AbortController()
    const events = createGatewayEvents()
    let now = baseNow
    const epoch = randomUUID()
    const sessionId = initializePrimary(db, now)
    const sample = { hostMemAvailable: gatewayReserveBytes + routerReserveBytes + oneWorker, cgroupAvailable: Infinity }
    const budget = createMemoryBudget({ maxPhysicalWorkerSlots: 1, probe: () => sample })
    let orchestrator!: ReturnType<typeof createPrimaryOrchestrator>
    const permissions = createPermissionCoordinator(
      db, epoch, events, createGatewayGates(), controller.signal, 60_000, () => {},
      (permission) => orchestrator.permissionChanged(permission),
    )
    orchestrator = createPrimaryOrchestrator({
      db, sessionId, epoch, events, permissions, shutdown: controller.signal, workspace,
      attachments: createAttachmentStore(db, workspace), budget,
      executor: { async execute() { return 'completed' as const }, async close() {} },
      desktopAutomationEnabled: false, workerEnabled: true, fake: true, wakeOutbox() {},
      now: () => now,
    })

    // Inject fault when publishing primary message via events.persistent
    const origPersistent = events.persistent
    vi.spyOn(events, 'persistent').mockImplementation((event, ...rest) => {
      if (event.type === 'message.created' && event.message.kind === 'system_notice') {
        throw new Error('simulated notice broadcast failure')
      }
      return origPersistent(event, ...rest)
    })

    try {
      const created = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
        localId: randomUUID(), text: '运行任务', title: '故障隔离测试',
      }, { now, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
      if (created.result !== 'created') throw new Error(created.result)
      const threadId = created.taskThread.sessionId
      // Legacy oversized 161-char branch_label must NOT break ownership check or coordinator waiting/settling
      db.prepare('UPDATE task_threads SET branch_label = ? WHERE session_id = ?').run('b'.repeat(161), threadId)
      const turn = claimTask(db, sessionId, 'worker', epoch, now + 1)!

      const turnV1 = projectTurnV1(turn)
      const progress = createTurnProgress(turnV1, events)
      try {
        const decisionPromise = permissions.request(turnV1, 'tc-fault-1', {
          action: '高危操作',
          targetSummary: 'target',
          options: [{ optionId: 'allow_once', kind: 'allow_once' }],
        }, controller.signal, progress)

        await expect.poll(() => db.prepare("SELECT count(*) AS n FROM permission_requests WHERE turn_id = ? AND status = 'pending'").get(turn.id))
          .toEqual({ n: 1 })
        const permRow = db.prepare('SELECT id FROM permission_requests WHERE turn_id = ?').get(turn.id)!
        const resolved = await permissions.resolve(String(permRow.id), { outcome: 'selected', optionId: 'allow_once' })
        expect(resolved.result).toBe('resolved')
        expect(await decisionPromise).toEqual({ outcome: 'selected', optionId: 'allow_once' })
      } finally {
        progress.stop()
      }
    } finally {
      controller.abort()
      permissions.close()
      await orchestrator.close()
      db.close()
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TurnV2 } from '@hachimi/protocol'
import { projectTurnV1 } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentExecutor, AgentTurn } from '../src/acp/agent-executor.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { bootstrapPrimary } from '../src/db/primary-read.ts'
import { findTask } from '../src/db/primary-tasks.ts'
import { createSession } from '../src/db/sessions.ts'
import {
  beginCancellation, recordOperation, settleCancellation,
  workerExtendedSilenceTimeoutMs, workerWatchdogTimeoutMs,
} from '../src/db/steering.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { beginTurnWithUserMessage } from '../src/db/turns.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createBrokerGrants, type WorkbenchBinding } from '../src/services/broker-grants.ts'
import { dispatchWorkbench } from '../src/services/broker-workbench.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createMemoryBudget, gatewayReserveBytes, routerReserveBytes, workerStartupPeakBytes, workerSteadyBytes } from '../src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryOrchestrator } from '../src/services/primary-orchestrator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { prepareWorkerAttempt } from '../src/services/worker-attempt-environment.ts'
import { workerAttemptEvents } from '../src/services/worker-attempt-events.ts'

const oneWorker = workerStartupPeakBytes + workerSteadyBytes

afterEach(() => {
  vi.useRealTimers()
})

async function createOrchestratorHarness(options: {
  execute: AgentExecutor['execute']
  now: () => number
  permissionLifetimeMs?: number
}) {
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-watchdog-'))
  const db = openDatabase(':memory:')
  const epoch = 'epoch'
  const sessionId = initializePrimary(db, options.now())
  const controller = new AbortController()
  const events = createGatewayEvents()
  const sample = { hostMemAvailable: gatewayReserveBytes + routerReserveBytes + oneWorker, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots: 1, probe: () => sample })
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), controller.signal, options.permissionLifetimeMs ?? 60 * 60_000, () => {})
  const orchestrator = createPrimaryOrchestrator({
    db, sessionId, epoch, events, shutdown: controller.signal, permissions, workspace,
    attachments: createAttachmentStore(db, workspace), budget,
    executor: { execute: options.execute, async close() {} },
    desktopAutomationEnabled: false, workerEnabled: true, fake: true, wakeOutbox() {},
    permissionLifetimeMs: options.permissionLifetimeMs ?? 60 * 60_000,
    workerWatchdogTimeoutMs,
    workerExtendedSilenceTimeoutMs,
    now: options.now,
  })

  function startThread(text: string) {
    const created = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: randomUUID(), text,
    }, { now: options.now(), runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (created.result !== 'created') throw new Error('expected thread')
    orchestrator.threadAdmitted({ turn: created.turn, message: created.message })
    return created
  }

  return {
    db, sessionId, epoch, workspace, events, permissions, orchestrator, startThread,
    approvals: (targetSessionId = sessionId) => bootstrapPrimary(db, targetSessionId, epoch, 50, 20, options.now()).pendingPermissions,
    async close() {
      controller.abort()
      permissions.close()
      try { await orchestrator.close() }
      finally { db.close(); await rm(workspace, { recursive: true, force: true }) }
    },
  }
}

it.each(['self', 'research'] as const)('extends silence deadline to 60m for active %s subagent and stops at D and post-D', async (subagentType) => {
  let clock = Date.now()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()

  const h = await createOrchestratorHarness({
    now: () => clock,
    async execute(turn) {
      await turn.onUpdate({
        type: 'tool_call',
        sessionId: turn.sessionId,
        toolCallId: 'sub-1',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        subagentType,
        subagentWorkspace: 'inherit',
      })
      await turn.onUpdate({
        type: 'tool_call_update',
        sessionId: turn.sessionId,
        toolCallId: 'sub-1',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        subagentType,
        subagentWorkspace: 'inherit',
      })
      entered.resolve()
      await release.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })

  try {
    const { turn } = h.startThread(`run ${subagentType} subagent`)
    await entered.promise
    const ackedAt = clock
    const deadline = ackedAt + workerExtendedSilenceTimeoutMs

    // Advance past 15m ordinary watchdog -> must survive
    clock = ackedAt + workerWatchdogTimeoutMs + 1
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('running')

    // D - 1 -> must still survive
    clock = deadline - 1
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('running')

    // Exact D -> must be stopped by watchdog
    clock = deadline
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('cancelling')
    expect(findTask(h.db, turn.id)?.reason).toBe('后台任务或审批超时')

    release.resolve()
    await expect.poll(() => findTask(h.db, turn.id)?.executionStatus)
      .toBe(subagentType === 'self' ? 'interrupted_unknown' : 'failed')

    // Post-D check on a fresh turn also stops when now > D
    const secondEntered = Promise.withResolvers<void>()
    const secondRelease = Promise.withResolvers<void>()
    const h2 = await createOrchestratorHarness({
      now: () => clock,
      async execute(turn2) {
        await turn2.onUpdate({
          type: 'tool_call',
          sessionId: turn2.sessionId,
          toolCallId: 'sub-2',
          name: 'invoke_subagent',
          kind: 'other',
          status: 'in_progress',
          subagentType,
          subagentWorkspace: 'inherit',
        })
        secondEntered.resolve()
        await secondRelease.promise
        return turn2.signal.aborted ? 'cancelled' : 'completed'
      },
    })
    try {
      const { turn: turn2 } = h2.startThread(`run ${subagentType} post-D`)
      await secondEntered.promise
      clock += workerExtendedSilenceTimeoutMs + 500
      h2.orchestrator.checkWatchdog(clock)
      expect(findTask(h2.db, turn2.id)?.executionStatus).toBe('cancelling')
      secondRelease.resolve()
      await expect.poll(() => findTask(h2.db, turn2.id)?.executionStatus).not.toBe('cancelling')
    } finally {
      await h2.close()
    }
  } finally {
    release.resolve()
    await h.close()
  }
})

it('does not move deadline on duplicate completed, does not resurrect failed on late in_progress, and preserves acked across permission + duplicate completed', async () => {
  let clock = Date.now()
  let activeTurn!: AgentTurn
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()

  const h = await createOrchestratorHarness({
    now: () => clock,
    async execute(turn) {
      activeTurn = turn
      entered.resolve()
      await release.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })

  try {
    // Case A: duplicate completed never moves D1 -> D2
    const { turn: t1 } = h.startThread('dup completed')
    await entered.promise
    const tAck1 = clock
    await activeTurn.onUpdate({
      type: 'tool_call', sessionId: t1.sessionId, toolCallId: 'sub-dup',
      name: 'invoke_subagent', kind: 'other', status: 'in_progress', subagentType: 'self', subagentWorkspace: 'inherit',
    })
    await activeTurn.onUpdate({
      type: 'tool_call_update', sessionId: t1.sessionId, toolCallId: 'sub-dup',
      name: 'invoke_subagent', kind: 'other', status: 'completed',
    })
    const d1 = tAck1 + workerExtendedSilenceTimeoutMs
    clock = tAck1 + 5 * 60_000
    await activeTurn.onUpdate({
      type: 'tool_call_update', sessionId: t1.sessionId, toolCallId: 'sub-dup',
      name: 'invoke_subagent', kind: 'other', status: 'completed',
    })
    // At D1 (which is before D2 = tAck1 + 5m + 60m), watchdog must STILL stop at D1!
    clock = d1
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, t1.id)?.executionStatus).toBe('cancelling')
    release.resolve()
    await expect.poll(() => findTask(h.db, t1.id)?.executionStatus).toBe('interrupted_unknown')
  } finally {
    release.resolve()
    await h.close()
  }

  // Case B: failed -> late in_progress does not resurrect subagent deadline
  let clockB = Date.now()
  let turnB!: AgentTurn
  const enteredB = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()
  const hB = await createOrchestratorHarness({
    now: () => clockB,
    async execute(turn) {
      turnB = turn
      enteredB.resolve()
      await releaseB.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })
  try {
    const { turn } = hB.startThread('failed then late in_progress')
    await enteredB.promise
    await turnB.onUpdate({
      type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'sub-fail',
      name: 'send_message', kind: 'other', status: 'in_progress',
    })
    await turnB.onUpdate({
      type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'sub-fail',
      name: 'send_message', kind: 'other', status: 'failed',
    })
    // Late in_progress must NOT resurrect subagentCalls or toolStates
    await turnB.onUpdate({
      type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'sub-fail',
      name: 'send_message', kind: 'other', status: 'in_progress',
    })
    clockB += workerWatchdogTimeoutMs + 1
    hB.orchestrator.checkWatchdog(clockB)
    expect(findTask(hB.db, turn.id)?.executionStatus).toBe('cancelling')
    releaseB.resolve()
    await expect.poll(() => findTask(hB.db, turn.id)?.executionStatus).toBe('failed')
  } finally {
    releaseB.resolve()
    await hB.close()
  }

  // Case C: completed -> permission -> duplicate completed keeps original acked deadline
  let clockC = Date.now()
  let turnC!: AgentTurn
  const enteredC = Promise.withResolvers<void>()
  const releaseC = Promise.withResolvers<void>()
  const hC = await createOrchestratorHarness({
    now: () => clockC,
    async execute(turn) {
      turnC = turn
      enteredC.resolve()
      await releaseC.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })
  try {
    const { turn } = hC.startThread('completed then permission then dup completed')
    await enteredC.promise
    const ackTime = clockC
    await turnC.onUpdate({
      type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'sub-perm-race',
      name: 'invoke_subagent', kind: 'other', status: 'completed', subagentType: 'self', subagentWorkspace: 'inherit',
    })
    clockC = ackTime + 10 * 60_000
    const permPromise = turnC.onPermission({
      sessionId: turn.sessionId,
      toolCall: { toolCallId: 'sub-perm-race', kind: 'other', name: 'invoke_subagent' },
      options: [{ optionId: 'allow_once', kind: 'allow_once' }],
    }, turnC.signal)
    expect(await permPromise).toEqual({ outcome: 'selected', optionId: 'allow_once' })
    await turnC.onUpdate({
      type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'sub-perm-race',
      name: 'invoke_subagent', kind: 'other', status: 'completed',
    })
    // Original ackTime + 60m still triggers stop (not ackTime + 10m + 60m)
    clockC = ackTime + workerExtendedSilenceTimeoutMs
    hC.orchestrator.checkWatchdog(clockC)
    expect(findTask(hC.db, turn.id)?.executionStatus).toBe('cancelling')
    releaseC.resolve()
    await expect.poll(() => findTask(hC.db, turn.id)?.executionStatus).toBe('interrupted_unknown')
  } finally {
    releaseC.resolve()
    await hC.close()
  }
})

it('handles ordinary in-flight tool vs think vs completed->metadata-only vs manage_subagents', async () => {
  // 1. Ordinary in-flight execute tool survives D-1 and stops at D
  let clock = Date.now()
  let turn1!: AgentTurn
  const entered1 = Promise.withResolvers<void>()
  const release1 = Promise.withResolvers<void>()
  const h1 = await createOrchestratorHarness({
    now: () => clock,
    async execute(turn) {
      turn1 = turn
      entered1.resolve()
      await release1.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })
  try {
    const { turn } = h1.startThread('ordinary tool')
    await entered1.promise
    await turn1.onUpdate({
      type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'exec-1', kind: 'execute', status: 'in_progress',
    })
    const startAt = clock
    clock = startAt + workerExtendedSilenceTimeoutMs - 1
    h1.orchestrator.checkWatchdog(clock)
    expect(findTask(h1.db, turn.id)?.executionStatus).toBe('running')
    clock = startAt + workerExtendedSilenceTimeoutMs
    h1.orchestrator.checkWatchdog(clock)
    expect(findTask(h1.db, turn.id)?.executionStatus).toBe('cancelling')
    release1.resolve()
    await expect.poll(() => findTask(h1.db, turn.id)?.executionStatus).toBe('interrupted_unknown')
  } finally {
    release1.resolve()
    await h1.close()
  }

  // 2. think + completed->metadata-only + completed manage_subagents do NOT extend beyond 15m watchdog
  let clock2 = Date.now()
  let turn2!: AgentTurn
  const entered2 = Promise.withResolvers<void>()
  const release2 = Promise.withResolvers<void>()
  const h2 = await createOrchestratorHarness({
    now: () => clock2,
    async execute(turn) {
      turn2 = turn
      entered2.resolve()
      await release2.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })
  try {
    const { turn } = h2.startThread('non-extending tools')
    await entered2.promise
    await turn2.onUpdate({
      type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'think-1', kind: 'think', status: 'in_progress',
    })
    await turn2.onUpdate({
      type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'read-1', kind: 'read', status: 'completed',
    })
    // Metadata-only update after completed must NOT re-activate toolStates
    await turn2.onUpdate({
      type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'read-1', title: 'updated title',
    })
    // Statusless tool_call_update for unknown call must NOT activate toolStates
    await turn2.onUpdate({
      type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'unknown-call', title: 'only metadata',
    })
    // manage_subagents completed does NOT enter subagentCalls
    await turn2.onUpdate({
      type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'mgr-1', name: 'manage_subagents', kind: 'other', status: 'in_progress',
    })
    await turn2.onUpdate({
      type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'mgr-1', name: 'manage_subagents', kind: 'other', status: 'completed',
    })

    clock2 += workerWatchdogTimeoutMs + 1
    h2.orchestrator.checkWatchdog(clock2)
    expect(findTask(h2.db, turn.id)?.executionStatus).toBe('cancelling')
    release2.resolve()
    await expect.poll(() => findTask(h2.db, turn.id)?.executionStatus).toBe('failed')
  } finally {
    release2.resolve()
    await h2.close()
  }
})

it('preserves live 60m workbench approval past 15m watchdog and 20m broker grant idle, refreshes post-approval execution, and stops expired approvals immediately', async () => {
  const t0 = 1_700_000_000_000
  vi.useFakeTimers({ now: t0, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })

  // 1. Broker grant idle timer stays alive while progress.hasPendingPermission() is true (approve at minute 25!)
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-workbench-25m-'))
  try {
    using db = openDatabase(':memory:')
    const session = createSession(db, 'Workbench 25m', t0)
    const runEpoch = 'epoch-wb'
    const { turn } = beginTurnWithUserMessage(db, { sessionId: session.id, localId: 'wb-1', text: 'wb', runEpoch, now: t0 })
    if (!turn) throw new Error('expected turn')
    db.prepare("UPDATE turns SET source = 'worker', execution_status = 'running' WHERE id = ?").run(turn.id)
    const task = findTask(db, turn.id)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, runEpoch, events, createGatewayGates(), controller.signal, 60 * 60_000, () => {})
    let clearedAt: number | undefined
    const progress = createTurnProgress(projectTurnV1(task), events, 2, Date.now, false, (atMs) => { clearedAt = atMs })
    const grants = createBrokerGrants(() => true, 20 * 60_000)
    const ranTool = vi.fn(async () => ({ ok: true }))
    const tools = new Map([
      ['wb_action', {
        definition: { name: 'wb_action', description: 'Workbench Action', inputSchema: { type: 'object' } },
        access: 'approval' as const,
        prepare: (args: Record<string, unknown>) => ({
          input: args,
          describeApproval: () => ({ action: '执行工作台操作', targetSummary: 'wb_action' }),
          run: ranTool,
        }),
      }],
    ])
    const binding: WorkbenchBinding = {
      runEpoch, turnId: task.id, executionGeneration: task.generation,
      tools: tools as unknown as WorkbenchBinding['tools'],
    }
    const issued = grants.issue(binding, task, progress, controller.signal, () => {})
    issued.grant.phase = 'ready'

    const callPromise = dispatchWorkbench(issued.grant, binding, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wb_action', arguments: {} },
    }, grants.valid, permissions)
    // Wait for permission row creation
    await Promise.resolve()
    await Promise.resolve()
    const pendingRow = db.prepare("SELECT id FROM permission_requests WHERE turn_id = ? AND status = 'pending'").get(task.id) as { id: string } | undefined
    expect(pendingRow).toBeDefined()
    expect(progress.hasPendingPermission()).toBe(true)

    // Advance 20m -> broker grant idle timer fires, sees hasPendingPermission() === true, and refreshes instead of revoking!
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(issued.signal.aborted).toBe(false)
    expect(grants.valid(issued.grant)).toBe(true)

    // Approve at minute 25!
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    const resolved = await permissions.resolve(pendingRow!.id, { outcome: 'selected', optionId: 'allow_once' })
    expect(resolved.result).toBe('resolved')
    await expect(callPromise).resolves.toMatchObject({ content: [{ type: 'text', text: '{"ok":true}' }] })
    expect(ranTool).toHaveBeenCalledTimes(1)
    expect(progress.hasPendingPermission()).toBe(false)
    expect(clearedAt).toBe(t0 + 25 * 60_000)

    controller.abort()
    progress.stop()
    permissions.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  // 2. Orchestrator watchdog: live 60m approval survives 15m watchdog, post-approval silent execution gets fresh window,
  // and expired approval stops immediately even alongside another live pending approval.
  vi.useRealTimers()
  let clock = Date.now()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const h = await createOrchestratorHarness({
    now: () => clock,
    permissionLifetimeMs: 60 * 60_000,
    async execute(turn) {
      await turn.onUpdate({
        type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'wb-tool', kind: 'execute', status: 'in_progress',
      })
      entered.resolve()
      const decision = await turn.onPermission({
        sessionId: turn.sessionId,
        toolCall: { toolCallId: 'wb-tool', kind: 'execute', title: 'Workbench Tool' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      }, turn.signal)
      expect(decision).toEqual({ outcome: 'selected', optionId: 'allow_once' })
      await release.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })
  try {
    const { turn } = h.startThread('workbench approval watchdog')
    await entered.promise
    await vi.waitFor(() => expect(h.approvals(turn.sessionId)).toHaveLength(1))
    const approval = h.approvals(turn.sessionId)[0]!

    // Advance 25m while approval is live -> watchdog skips!
    clock += 25 * 60_000
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('running')

    // Approve at minute 25 -> onPermissionsCleared refreshes lastActivityAtMs & heartbeat_at_ms!
    await h.permissions.resolve(approval.id, { outcome: 'selected', optionId: 'allow_once' })
    await Promise.resolve()
    await Promise.resolve()
    const approvedAt = clock

    // Silent execution of the approved tool survives past approvedAt + 15m and up to approvedAt + 60m - 1
    clock = approvedAt + workerExtendedSilenceTimeoutMs - 1
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('running')

    // Insert an expired permission alongside a second live pending permission -> stops IMMEDIATELY!
    const liveReqId = randomUUID()
    const expiredReqId = randomUUID()
    h.db.prepare(`
      INSERT INTO permission_requests (id, session_id, turn_id, tool_call_id, action, target_summary, options, status, created_at_ms, expires_at_ms, run_epoch)
      VALUES (?, ?, ?, 'live-tc', 'act', 'tgt', '[]', 'pending', ?, ?, ?)
    `).run(liveReqId, turn.sessionId, turn.id, clock, clock + 60 * 60_000, h.epoch)
    h.db.prepare(`
      INSERT INTO permission_requests (id, session_id, turn_id, tool_call_id, action, target_summary, options, status, created_at_ms, expires_at_ms, run_epoch)
      VALUES (?, ?, ?, 'exp-tc', 'act', 'tgt', '[]', 'pending', ?, ?, ?)
    `).run(expiredReqId, turn.sessionId, turn.id, clock - 2000, clock - 1, h.epoch)

    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('cancelling')
    expect(findTask(h.db, turn.id)?.reason).toBe('后台任务或审批超时')
    release.resolve()
    await expect.poll(() => findTask(h.db, turn.id)?.executionStatus).toBe('interrupted_unknown')
  } finally {
    release.resolve()
    await h.close()
  }
})

it('excludes compact attempts and disarms deadline on onDrainingUpdate, disconnect, and abort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-watchdog-exclusions-'))
  try {
    using db = openDatabase(':memory:')
    let clock = 1_700_000_000_000
    const epoch = 'epoch-exc'
    const sessionId = initializePrimary(db, clock)
    const root = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: randomUUID(), text: 'normal turn',
    }, { now: clock, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (root.result !== 'created') throw new Error('expected root')
    db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(root.turn.id)
    const task = findTask(db, root.turn.id)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), controller.signal, 60_000, () => {})
    const attemptDeadlines = new Map<string, () => number | undefined>()
    const ctx = {
      db, events, permissions, workspace: dir, fake: true, desktopAutomationEnabled: false,
      attachments: createAttachmentStore(db, dir), modelRouter: new AdaptiveModelRouter(db),
      executor: { async execute() { return 'completed' as const }, async close() {} },
      attemptDeadlines, workerExtendedSilenceTimeoutMs, now: () => clock,
    }
    const env = await prepareWorkerAttempt(ctx, task, controller.signal, 1)
    if ('error' in env) throw new Error(env.error)

    // 1. Normal attempt: onDrainingUpdate never mutates deadline; abort disarms
    const attempt = workerAttemptEvents(ctx, task, controller.signal, {}, env)
    const attemptController = new AbortController()
    const disarm = attempt.beginExecution(attemptController.signal)
    const deadlineKey = `${task.id}:${task.generation}`
    const { onDrainingUpdate, onUpdate } = attempt.handlers(() => undefined)
    onDrainingUpdate?.({
      type: 'tool_call', sessionId: task.sessionId, toolCallId: 'drain-sub',
      name: 'invoke_subagent', kind: 'other', status: 'in_progress', subagentType: 'self', subagentWorkspace: 'inherit',
    })
    expect(attemptDeadlines.get(deadlineKey)?.()).toBeUndefined()

    await onUpdate({
      type: 'tool_call', sessionId: task.sessionId, toolCallId: 'live-sub',
      name: 'invoke_subagent', kind: 'other', status: 'in_progress', subagentType: 'self', subagentWorkspace: 'inherit',
    })
    expect(attemptDeadlines.get(deadlineKey)?.()).toBe(clock + workerExtendedSilenceTimeoutMs)

    attemptController.abort()
    expect(attemptDeadlines.has(deadlineKey)).toBe(false)
    disarm()
    await attempt.stop()

    // 2. Disarm on disconnect
    const attempt2 = workerAttemptEvents(ctx, task, controller.signal, {}, env)
    const disarm2 = attempt2.beginExecution(new AbortController().signal)
    await attempt2.handlers(() => undefined).onUpdate({
      type: 'tool_call', sessionId: task.sessionId, toolCallId: 'live-exec', kind: 'execute', status: 'in_progress',
    })
    expect(attemptDeadlines.get(deadlineKey)?.()).toBe(clock + workerExtendedSilenceTimeoutMs)
    disarm2()
    expect(attemptDeadlines.has(deadlineKey)).toBe(false)
    await attempt2.stop()

    // 3. Compact attempt disables silenceDeadline() completely
    const compactTask: TurnV2 = { ...task, id: randomUUID(), generation: 1 }
    const compactEnv = { ...env, input: { ...env.input, operationKind: 'compact' as const } }
    const compactAttempt = workerAttemptEvents(ctx, compactTask, controller.signal, {}, compactEnv)
    const disarmCompact = compactAttempt.beginExecution(new AbortController().signal)
    expect(attemptDeadlines.has(`${compactTask.id}:${compactTask.generation}`)).toBe(false)
    disarmCompact()
    await compactAttempt.stop()
    permissions.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('preserves watchdogReason alongside uncertainReason in settleCancellation across all combinations', () => {
  using db = openDatabase(':memory:')
  const now = 10_000
  const epoch = 'epoch-settle'
  const sessionId = initializePrimary(db, now)

  function makeRunningTurn(label: string) {
    const { turn } = beginTurnWithUserMessage(db, { sessionId, localId: label, text: label, runEpoch: epoch, now })
    if (!turn) throw new Error('expected turn')
    db.prepare("UPDATE turns SET source = 'worker', execution_status = 'running' WHERE id = ?").run(turn.id)
    return findTask(db, turn.id)!
  }

  // 1. Ordinary cancel (no watchdogReason, drained=true, 0 receipts)
  const t1 = makeRunningTurn('ordinary-cancel')
  const c1 = beginCancellation(db, sessionId, t1.id, t1.generation, now + 1)!
  const s1 = settleCancellation(db, c1.task, now + 2, epoch, true)!
  expect(s1.task.executionStatus).toBe('cancelled')
  expect(s1.task.reason).toBeNull()

  // 2. Watchdog + 1 receipt
  const t2 = makeRunningTurn('watchdog-1-receipt')
  recordOperation(db, t2, 'op-1', '后台命令', 'dispatched_unknown', now + 1)
  const c2 = beginCancellation(db, sessionId, t2.id, t2.generation, now + 2, undefined, '后台任务或审批超时')!
  const s2 = settleCancellation(db, c2.task, now + 3, epoch, true)!
  expect(s2.task.executionStatus).toBe('interrupted_unknown')
  expect(s2.task.reason).toBe('后台任务或审批超时；执行已隔离，有操作结果待核对（后台命令）')

  // 3. Watchdog + 2 receipts
  const t3 = makeRunningTurn('watchdog-2-receipts')
  recordOperation(db, t3, 'op-a', '后台命令', 'dispatched_unknown', now + 1)
  recordOperation(db, t3, 'op-b', '工作区文件', 'dispatched_unknown', now + 2)
  const c3 = beginCancellation(db, sessionId, t3.id, t3.generation, now + 3, undefined, '后台任务或审批超时')!
  const s3 = settleCancellation(db, c3.task, now + 4, epoch, true)!
  expect(s3.task.executionStatus).toBe('interrupted_unknown')
  expect(s3.task.reason).toBe('后台任务或审批超时；执行已隔离，有 2 项操作结果待核对（后台命令、工作区文件）')

  // 4. Watchdog + !drained with 0 receipts
  const t4 = makeRunningTurn('watchdog-undrained-0')
  const c4 = beginCancellation(db, sessionId, t4.id, t4.generation, now + 1, undefined, '后台任务或审批超时')!
  const s4 = settleCancellation(db, c4.task, now + 2, epoch, false)!
  expect(s4.task.executionStatus).toBe('interrupted_unknown')
  expect(s4.task.reason).toBe('后台任务或审批超时；执行已中断，无法确认上一轮是否完成')
})

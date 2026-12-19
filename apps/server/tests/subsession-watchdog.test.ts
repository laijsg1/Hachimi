import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TurnV2 } from '@hachimi/protocol'
import { projectTurnV1 } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentExecutor, AgentTurn } from '../src/acp/agent-executor.ts'
import { AgyAcpExecutor } from '../src/acp/agy-acp-executor.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../src/acp/session-cache-home.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { importLegacyMemory } from '../src/db/memory-items.ts'
import { bootstrapPrimary, readTaskContext, readValidatedInterruptedDraft } from '../src/db/primary-read.ts'
import { findTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { claimWorkerBinding, recordWorkerQuiescence, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { createSession, listMessagesV2 } from '../src/db/sessions.ts'
import {
  beginCancellation, completeAutoDeliveredWorker, recordOperation, settleCancellation,
  workerExtendedSilenceTimeoutMs, workerStaleAfterTextGraceMs, workerWatchdogTimeoutMs,
} from '../src/db/steering.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { readDirectTurnDraft, saveTurnSteps } from '../src/db/turn-steps.ts'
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
import { workerAttemptEvents, type StaleBackgroundClassifier } from '../src/services/worker-attempt-events.ts'
import { estimateInterruptedDraftDelta, workerDelta } from '../src/services/worker-prompt.ts'

const fakeAgyPath = fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url))

const oneWorker = workerStartupPeakBytes + workerSteadyBytes

afterEach(() => {
  vi.useRealTimers()
})

async function createOrchestratorHarness(options: {
  execute: AgentExecutor['execute']
  now: () => number
  permissionLifetimeMs?: number
  workerStaleAfterTextGraceMs?: number
  classifyStaleBackgroundReply?: StaleBackgroundClassifier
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
    workerStaleAfterTextGraceMs: options.workerStaleAfterTextGraceMs,
    classifyStaleBackgroundReply: options.classifyStaleBackgroundReply,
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

it('auto-delivers completed final text after 3m when only a stale background tool lingers, and protects 35m builds on progress updates', async () => {
  // Part A: Reproduces the 53-minute stall incident -> 3m fast stop + auto-deliver final text!
  let clock = 1_700_000_000_000
  let activeTurn!: AgentTurn
  const entered = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<string>()
  const h = await createOrchestratorHarness({
    now: () => clock,
    classifyStaleBackgroundReply: async () => 'final_reply',
    async execute(turn) {
      activeTurn = turn
      await turn.onUpdate({
        type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'bg-zombie', kind: 'execute', status: 'in_progress',
      })
      entered.resolve()
      await new Promise<void>((resolve) => {
        if (turn.signal.aborted) { resolve(); return }
        turn.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      aborted.resolve(String(turn.signal.reason))
      // Graceful cancel emits failed for the hanging background tool
      await turn.onDrainingUpdate?.({
        type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'bg-zombie', kind: 'execute', status: 'failed',
      })
      return 'cancelled'
    },
  })
  try {
    const { turn } = h.startThread('fix worker env and run verify')
    await entered.promise
    // T+20m: model produces complete final reply, followed by usage_update
    clock += 20 * 60_000
    await activeTurn.onUpdate({
      type: 'agent_message_chunk', sessionId: turn.sessionId,
      text: '所有检查均已通过，以下是完整验证总结与待签收项，请确认是否提交 PR。',
    })
    await activeTurn.onUpdate({
      type: 'usage_update', sessionId: turn.sessionId,
      usage: { inputTokens: 1000, outputTokens: 5546, cachedInputTokens: 800 },
    })

    // T+22m59s (2m59s after text): still running
    clock += workerStaleAfterTextGraceMs - 1
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('running')

    // T+23m (3m after text): triggers Hydrogen micro-check -> auto-deliver!
    clock += 1
    h.orchestrator.checkWatchdog(clock)
    expect(await aborted.promise).toBe('stale_background_auto_deliver')
    await expect.poll(() => findTask(h.db, turn.id)?.executionStatus).toBe('completed')
    const messages = listMessagesV2(h.db, turn.sessionId, { limit: 10 })
    const assistantMsg = messages.find((m) => m.role === 'assistant')
    expect(assistantMsg?.text).toContain('所有检查均已通过')
    expect(assistantMsg?.text).toMatch(/检测到一条残留后台命令长时间无响应|lingering background command stopped responding/u)
  } finally {
    await h.close()
  }

  // Part B: 35m legitimate build + T+16m progress ping classified as progress_update -> NOT killed at 3m!
  let clockB = 1_700_000_000_000
  let turnB!: AgentTurn
  const enteredB = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()
  const hB = await createOrchestratorHarness({
    now: () => clockB,
    classifyStaleBackgroundReply: async () => 'progress_update',
    async execute(turn) {
      turnB = turn
      await turn.onUpdate({
        type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'long-build', kind: 'execute', status: 'in_progress',
      })
      enteredB.resolve()
      await releaseB.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })
  try {
    const { turn } = hB.startThread('run 35m full build')
    await enteredB.promise
    const buildStart = clockB
    // T+16m: brief interim status update
    clockB = buildStart + 16 * 60_000
    await turnB.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: '构建仍在运行，继续等待。' })
    // T+19m (3m after text): micro-check says progress_update -> survives!
    clockB = buildStart + 19 * 60_000
    hB.orchestrator.checkWatchdog(clockB)
    await Promise.resolve()
    await Promise.resolve()
    hB.orchestrator.checkWatchdog(clockB)
    expect(findTask(hB.db, turn.id)?.executionStatus).toBe('running')
    // T+35m: still alive!
    clockB = buildStart + 35 * 60_000
    hB.orchestrator.checkWatchdog(clockB)
    expect(findTask(hB.db, turn.id)?.executionStatus).toBe('running')
    // T+60m: hard per-tool ceiling stops at original buildStart + 60m (not slid to T+16m + 60m!)
    clockB = buildStart + workerExtendedSilenceTimeoutMs
    hB.orchestrator.checkWatchdog(clockB)
    expect(findTask(hB.db, turn.id)?.executionStatus).toBe('cancelling')
    releaseB.resolve()
    await expect.poll(() => findTask(hB.db, turn.id)?.executionStatus).toBe('interrupted_unknown')
  } finally {
    releaseB.resolve()
    await hB.close()
  }
})

it('uses independent per-tool deadlines so a 3s parallel read and usage_update neither falsely kill nor slide a 35m build', async () => {
  let clock = 1_700_000_000_000
  let activeTurn!: AgentTurn
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const h = await createOrchestratorHarness({
    now: () => clock,
    async execute(turn) {
      activeTurn = turn
      await turn.onUpdate({
        type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'build-1', kind: 'execute', status: 'in_progress',
      })
      entered.resolve()
      await release.promise
      return turn.signal.aborted ? 'cancelled' : 'completed'
    },
  })
  try {
    const { turn } = h.startThread('parallel read during long build')
    await entered.promise
    const t0 = clock
    // T+35m: quick parallel read starts and completes in 3s
    clock = t0 + 35 * 60_000
    await activeTurn.onUpdate({ type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'read-1', kind: 'read', status: 'in_progress' })
    clock = t0 + 35 * 60_000 + 3000
    await activeTurn.onUpdate({ type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'read-1', kind: 'read', status: 'completed' })
    // T+40m: usage_update arrives (must NOT slide build-1 deadline or heartbeat)
    clock = t0 + 40 * 60_000
    await activeTurn.onUpdate({ type: 'usage_update', sessionId: turn.sessionId, usage: { inputTokens: 10, outputTokens: 20, cachedInputTokens: 0 } })
    // T+59m59s: build-1 still survives
    clock = t0 + workerExtendedSilenceTimeoutMs - 1
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('running')
    // T+60m: build-1 stops at its OWN t0 + 60m deadline (not slid to T+35m + 60m!)
    clock = t0 + workerExtendedSilenceTimeoutMs
    h.orchestrator.checkWatchdog(clock)
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('cancelling')
    release.resolve()
    await expect.poll(() => findTask(h.db, turn.id)?.executionStatus).toBe('interrupted_unknown')
  } finally {
    release.resolve()
    await h.close()
  }
})

it('preserves turn-owned lastDraft on user cancel for Generation 2 and fences it out after memory forget', async () => {
  let clock = 1_700_000_000_000
  let turn1Handle!: AgentTurn
  let gen2PromptBlocks: unknown[] = []
  const gen1Entered = Promise.withResolvers<void>()
  const gen2Done = Promise.withResolvers<void>()
  let calls = 0

  const h = await createOrchestratorHarness({
    now: () => clock,
    async execute(turn) {
      calls++
      if (calls === 1) {
        turn1Handle = turn
        await turn.onUpdate({ type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'stuck-cmd', kind: 'execute', status: 'in_progress' })
        await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: '这是第一轮已完成的完整分析报告内容。' })
        gen1Entered.resolve()
        await new Promise<void>((resolve) => {
          if (turn.signal.aborted) { resolve(); return }
          turn.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        await turn.onDrainingUpdate?.({ type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'stuck-cmd', kind: 'execute', status: 'failed' })
        return 'cancelled'
      }
      gen2PromptBlocks = turn.blocks ?? []
      await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: '已基于上一轮草稿快速收尾。' })
      gen2Done.resolve()
      return 'completed'
    },
  })
  try {
    const { turn: t1 } = h.startThread('long task that stalls after writing reply')
    await gen1Entered.promise
    // User asks "卡主了？" (steer/cancel) -> seamless continuation without needs_review block!
    h.orchestrator.stop(t1.id, t1.generation, '卡主了？', t1.sessionId)
    await gen2Done.promise
    expect(readDirectTurnDraft(h.db, t1.id)?.text).toContain('这是第一轮已完成的完整分析报告内容')
    const gen2Text = gen2PromptBlocks
      .map((block) => (typeof block === 'object' && block !== null && 'text' in block ? String(block.text) : ''))
      .join('\n')
    expect(gen2Text).toContain('<previous_interrupted_draft advisory="true">')
    expect(gen2Text).toContain('这是第一轮已完成的完整分析报告内容')

    // Privacy fence: after memory forget, readTaskContext MUST NOT expose parent's interruptedDraft
    const gen2Row = h.db.prepare('SELECT id FROM turns WHERE parent_turn_id = ?').get(t1.id) as { id: string }
    const gen2Task = findTask(h.db, gen2Row.id)!
    expect(readTaskContext(h.db, gen2Task).interruptedDraft).toContain('这是第一轮已完成的完整分析报告内容')
    importLegacyMemory(h.db, [{ key: 'user', content: 'sensitive fact', revision: t1.memoryRevision + 1, updatedAtMs: clock + 5 }], t1.memoryRevision + 1)
    saveState(h.db, 'memory_revision', String(t1.memoryRevision + 1))
    const itemId = String((h.db.prepare('SELECT id FROM memory_items LIMIT 1').get() as { id: string }).id)
    forgetMemoryItem(h.db, itemId, clock + 10)
    expect(readTaskContext(h.db, gen2Task).interruptedDraft).toBeUndefined()
  } finally {
    await h.close()
  }
})

it('fake-agy hanging_tool enforces retain=false on stale_background_auto_deliver and exercises fail_tool, no_receipt, and ignore_cancel', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-fake-hanging-')))
  try {
    const cache = createSessionCache(await prepareSessionCacheRoot(root, 'worker'))
    const cred = await cache.credential(root, true)
    for (const cancelBehavior of ['fail_tool', 'no_receipt', 'ignore_cancel'] as const) {
      const scenarioPath = join(root, `scenario-${cancelBehavior}.json`)
      await writeFile(scenarioPath, JSON.stringify({
        steps: [
          { type: 'hanging_tool', toolCallId: `hang-${cancelBehavior}`, kind: 'execute', title: 'bg', cancelBehavior },
          { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final reply before hang' } } },
        ],
      }))
      const chainId = randomUUID()
      const reportScope = randomUUID()
      const runCwd = join(root, '.hachimi-worker', chainId)
      await mkdir(runCwd, { recursive: true })
      await mkdir(join(root, 'reports'), { recursive: true })
      const executor = new AgyAcpExecutor({
        cwd: root, executable: process.execPath, args: [fakeAgyPath, 'acp'],
        fakeAgy: { scenarioPath, dumpPath: join(root, `dump-${cancelBehavior}`), gateDir: root }, cancelMs: 250, sessionCache: cache,
      }, () => {}, () => {})
      const abort = new AbortController()
      const seenStatuses: string[] = []
      let quiescentCached: boolean | undefined
      const gotText = Promise.withResolvers<void>()
      const runPromise = executor.execute({
        usage: { role: 'worker', origin: 'primary_worker' },
        sessionId: `sess-${cancelBehavior}`, text: 'run', isolated: true, cwd: runCwd, signal: abort.signal,
        continuation: {
          activation: {
            format: 1, role: 'worker', mode: 'scoped', cwd: runCwd, homeScope: randomUUID(), chainId,
            epoch: randomUUID(), fence: 1, account: cred.account, credential: cred.credential,
            reportScope, mcpServers: [],
          },
          blocks: async () => [{ type: 'text', text: 'run' }],
          onPrepared() {},
          beforePrompt() {},
          onQuiescent(info) { quiescentCached = info.cached },
        },
        onUpdate(u) {
          if (u.type === 'agent_message_chunk') gotText.resolve()
          if ('toolCallId' in u && u.status) seenStatuses.push(u.status)
        },
        onDrainingUpdate(u) {
          if ('toolCallId' in u && u.status) seenStatuses.push('drain:' + u.status)
        },
        async onPermission() { return { outcome: 'cancelled' } },
      })
      await Promise.race([
        gotText.promise,
        runPromise.then((early) => { throw new Error(`unexpected_early_outcome:${cancelBehavior}:${early}`) }),
      ])
      abort.abort('stale_background_auto_deliver')
      const outcome = await runPromise
      await executor.close()
      // NEVER retain/cache a process aborted by stale_background_auto_deliver!
      expect(quiescentCached).toBe(false)
      if (cancelBehavior === 'fail_tool') {
        expect(outcome).toBe('cancelled')
        expect(seenStatuses.some((s) => s.endsWith('failed'))).toBe(true)
      } else if (cancelBehavior === 'no_receipt') {
        expect(outcome).toBe('cancelled')
        expect(seenStatuses.some((s) => s.endsWith('failed'))).toBe(false)
      } else {
        expect(outcome).toBe('interrupted_unknown')
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)

it('P0-1: explicit manual stop during stale_background_auto_deliver drainage revokes auto-delivery and publishes no reply', async () => {
  let clock = 1_700_000_000_000
  let activeTurn!: AgentTurn
  const entered = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const releaseDrain = Promise.withResolvers<void>()
  const h = await createOrchestratorHarness({
    now: () => clock,
    classifyStaleBackgroundReply: async () => 'final_reply',
    async execute(turn) {
      activeTurn = turn
      await turn.onUpdate({ type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'bg-1', kind: 'execute', status: 'in_progress' })
      entered.resolve()
      await new Promise<void>((resolve) => {
        if (turn.signal.aborted) { resolve(); return }
        turn.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      aborted.resolve()
      await releaseDrain.promise
      await turn.onDrainingUpdate?.({ type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'bg-1', kind: 'execute', status: 'failed' })
      return 'cancelled'
    },
  })
  try {
    const { turn } = h.startThread('manual stop beats auto deliver')
    await entered.promise
    clock += 20 * 60_000
    await activeTurn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: '已生成最终总结报告。' })
    clock += workerStaleAfterTextGraceMs
    h.orchestrator.checkWatchdog(clock)
    await aborted.promise
    expect(findTask(h.db, turn.id)?.executionStatus).toBe('cancelling')

    // User presses Stop during drainage -> revokes auto-deliver intent!
    h.orchestrator.stop(turn.id, turn.generation, undefined, turn.sessionId)
    releaseDrain.resolve()

    await expect.poll(() => findTask(h.db, turn.id)?.executionStatus).toBe('failed')
    const assistantMsgs = listMessagesV2(h.db, turn.sessionId, { limit: 10 }).filter((m) => m.role === 'assistant')
    expect(assistantMsgs).toHaveLength(0)
  } finally {
    releaseDrain.resolve()
    await h.close()
  }
})

it('P0-2: never auto-delivers a 258-char progress update when classifier is missing, undefined, or throws', async () => {
  const longProgress = '正在编译并运行完整回归测试套件，预计仍需 20 分钟完成，请继续耐心等待。'.repeat(10)
  expect(longProgress.length).toBeGreaterThan(200)

  for (const mode of ['missing', 'undefined', 'throws'] as const) {
    let clock = 1_700_000_000_000
    let activeTurn!: AgentTurn
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const h = await createOrchestratorHarness({
      now: () => clock,
      ...(mode === 'undefined' && { classifyStaleBackgroundReply: async () => undefined }),
      ...(mode === 'throws' && { classifyStaleBackgroundReply: async () => { throw new Error('hydrogen timeout') } }),
      async execute(turn) {
        activeTurn = turn
        await turn.onUpdate({ type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'build-long', kind: 'execute', status: 'in_progress' })
        entered.resolve()
        await release.promise
        return turn.signal.aborted ? 'cancelled' : 'completed'
      },
    })
    try {
      const { turn } = h.startThread(`long build ${mode}`)
      await entered.promise
      const t0 = clock
      clock = t0 + 16 * 60_000
      await activeTurn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: longProgress })
      clock = t0 + 19 * 60_000
      h.orchestrator.checkWatchdog(clock)
      await Promise.resolve()
      await Promise.resolve()
      h.orchestrator.checkWatchdog(clock)
      expect(findTask(h.db, turn.id)?.executionStatus).toBe('running')
      release.resolve()
      await expect.poll(() => findTask(h.db, turn.id)?.executionStatus).toBe('completed')
    } finally {
      release.resolve()
      await h.close()
    }
  }
})

it('P1-1: delivers the exact Hydrogen-classified text even when late cancellation text arrives during ACP drainage', async () => {
  let clock = 1_700_000_000_000
  let activeTurn!: AgentTurn
  const entered = Promise.withResolvers<void>()
  const h = await createOrchestratorHarness({
    now: () => clock,
    classifyStaleBackgroundReply: async () => 'final_reply',
    async execute(turn) {
      activeTurn = turn
      await turn.onUpdate({ type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'bg-drain', kind: 'execute', status: 'in_progress' })
      entered.resolve()
      await new Promise<void>((resolve) => {
        if (turn.signal.aborted) { resolve(); return }
        turn.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      await turn.onDrainingUpdate?.({ type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'bg-drain', kind: 'execute', status: 'failed' })
      await turn.onDrainingUpdate?.({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: 'Request cancelled by user.' })
      return 'cancelled'
    },
  })
  try {
    const { turn } = h.startThread('drain text should not overwrite classified answer')
    await entered.promise
    clock += 20 * 60_000
    await activeTurn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: 'CLASSIFIED_FINAL_ANSWER_42' })
    clock += workerStaleAfterTextGraceMs
    h.orchestrator.checkWatchdog(clock)
    await expect.poll(() => findTask(h.db, turn.id)?.executionStatus).toBe('completed')
    const assistantMsg = listMessagesV2(h.db, turn.sessionId, { limit: 10 }).find((m) => m.role === 'assistant')
    expect(assistantMsg?.text).toContain('CLASSIFIED_FINAL_ANSWER_42')
    expect(assistantMsg?.text).not.toContain('Request cancelled by user.')
  } finally {
    await h.close()
  }
})

it('P1-2: first subsession interrupt:true during watchdog auto-deliver drainage revokes auto-deliver and queues steer', async () => {
  let clock = 1_700_000_000_000
  let activeTurn!: AgentTurn
  const entered = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const releaseDrain = Promise.withResolvers<void>()
  const gen2Done = Promise.withResolvers<void>()
  let calls = 0
  const h = await createOrchestratorHarness({
    now: () => clock,
    classifyStaleBackgroundReply: async () => 'final_reply',
    async execute(turn) {
      calls++
      if (calls === 1) {
        activeTurn = turn
        await turn.onUpdate({ type: 'tool_call', sessionId: turn.sessionId, toolCallId: 'bg-sub', kind: 'execute', status: 'in_progress' })
        entered.resolve()
        await new Promise<void>((resolve) => {
          if (turn.signal.aborted) { resolve(); return }
          turn.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        aborted.resolve()
        await releaseDrain.promise
        await turn.onDrainingUpdate?.({ type: 'tool_call_update', sessionId: turn.sessionId, toolCallId: 'bg-sub', kind: 'execute', status: 'failed' })
        return 'cancelled'
      }
      await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: 'GEN2_STEERED_REPLY' })
      gen2Done.resolve()
      return 'completed'
    },
  })
  try {
    const { turn } = h.startThread('subsession interrupt during auto-deliver drain')
    await entered.promise
    clock += 20 * 60_000
    await activeTurn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: 'STALE_GEN1_ANSWER' })
    clock += workerStaleAfterTextGraceMs
    h.orchestrator.checkWatchdog(clock)
    await aborted.promise

    // User sends interrupt:true through actual subsession admission API while draining!
    const admitted = admitTaskThreadMessage(h.db, turn.sessionId, {
      localId: randomUUID(), text: '别停，换一种方案', interrupt: true,
    }, { now: clock + 1, runEpoch: h.epoch, maxPromptBytes })
    expect(admitted.result).toBe('created')
    if (admitted.result === 'created') {
      expect(admitted.turn.id).toBe(turn.id)
      h.orchestrator.threadAdmitted({
        turn: admitted.turn,
        message: admitted.message,
        ...('cancellation' in admitted && admitted.cancellation ? { cancellation: admitted.cancellation } : {}),
      })
    }
    releaseDrain.resolve()

    await gen2Done.promise
    await expect.poll(() => findTask(h.db, turn.id)?.executionStatus).toBe('failed')
    const assistantTexts = listMessagesV2(h.db, turn.sessionId, { limit: 10 })
      .filter((m) => m.role === 'assistant')
      .map((m) => m.text)
    expect(assistantTexts).toContain('GEN2_STEERED_REPLY')
    expect(assistantTexts.some((t) => t.includes('STALE_GEN1_ANSWER'))).toBe(false)
  } finally {
    releaseDrain.resolve()
    await h.close()
  }
})

it('P1-3 & P1-4: excludes pending wait_for, pending subagent, and non-worker routine from stale auto-delivery', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-watchdog-p134-'))
  const db = openDatabase(':memory:')
  const now = 1_700_000_000_000
  const sessionId = initializePrimary(db, now)
  const epoch = 'epoch'
  const events = createGatewayEvents()
  try {
    // Pending subagent excludes auto-delivery
    const created = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: randomUUID(), text: 'pending subagent',
    }, { now, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (created.result !== 'created') throw new Error('expected thread')
    const task = created.turn
    const abort = new AbortController()
    let clock = now
    let hasWait = false
    const ctx = {
      db, events, workspace, executor: { execute: async () => 'completed' as const, async close() {} },
      permissions: createPermissionCoordinator(db, epoch, events, createGatewayGates(), abort.signal, 60_000, () => {}),
      attachments: createAttachmentStore(db, workspace), modelRouter: new AdaptiveModelRouter(db),
      desktopAutomationEnabled: false, fake: true,
      now: () => clock,
      classifyStaleBackgroundReply: async () => 'final_reply' as const,
      attemptMonitors: new Map(),
      attemptDeadlines: new Map(),
    }
    const env = await prepareWorkerAttempt(ctx, task, abort.signal, 1)
    if ('error' in env) throw new Error(env.error)
    const ev = workerAttemptEvents(ctx, task, abort.signal, {}, env, { hasPendingWaitOrTakeover: () => hasWait })
    const disarm = ev.beginExecution(abort.signal)
    try {
      const h = ev.handlers(() => undefined)
      await h.onUpdate({ type: 'tool_call', sessionId: task.sessionId, toolCallId: 'bg-old', kind: 'execute', status: 'in_progress' })
      await h.onUpdate({ type: 'tool_call', sessionId: task.sessionId, toolCallId: 'sub-pend', name: 'invoke_subagent', kind: 'other', status: 'pending' })
      clock += 20 * 60_000
      await h.onUpdate({ type: 'agent_message_chunk', sessionId: task.sessionId, text: 'final reply' })
      clock += workerStaleAfterTextGraceMs
      const monitor = ctx.attemptMonitors.get(`${task.id}:${task.generation}`)!
      expect(monitor.checkStaleAutoDeliver(clock)).toBe('none')

      // Fail pending subagent -> now pending wait_for still blocks auto-delivery
      await h.onUpdate({ type: 'tool_call_update', sessionId: task.sessionId, toolCallId: 'sub-pend', name: 'invoke_subagent', kind: 'other', status: 'failed' })
      clock += 1000
      await h.onUpdate({ type: 'agent_message_chunk', sessionId: task.sessionId, text: ' updated final reply' })
      clock += workerStaleAfterTextGraceMs
      hasWait = true
      expect(monitor.checkStaleAutoDeliver(clock)).toBe('none')

      // Routine source is always excluded
      const routineTask: TurnV2 = { ...task, source: 'routine' }
      const evRoutine = workerAttemptEvents(ctx, routineTask, abort.signal, {}, env)
      const disarmR = evRoutine.beginExecution(abort.signal)
      try {
        const hr = evRoutine.handlers(() => undefined)
        await hr.onUpdate({ type: 'tool_call', sessionId: task.sessionId, toolCallId: 'r-bg', kind: 'execute', status: 'in_progress' })
        clock += 20 * 60_000
        await hr.onUpdate({ type: 'agent_message_chunk', sessionId: task.sessionId, text: 'routine final text' })
        clock += workerStaleAfterTextGraceMs
        expect(ctx.attemptMonitors.get(`${routineTask.id}:${routineTask.generation}`)!.checkStaleAutoDeliver(clock)).toBe('none')
      } finally {
        disarmR()
      }
    } finally {
      disarm()
      await ev.stop()
      ctx.permissions.close()
    }
  } finally {
    db.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

it('P1-5: preserves newest tail of 6 KiB XML-heavy/CJK/emoji drafts and matches estimateInterruptedDraftDelta byte budget', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-draft-tail-'))
  const db = openDatabase(':memory:')
  const now = 1_700_000_000_000
  const sessionId = initializePrimary(db, now)
  try {
    const created = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: randomUUID(), text: 'continue',
    }, { now, runEpoch: 'epoch', maxPromptBytes }, { key: randomUUID() }))
    if (created.result !== 'created') throw new Error('expected thread')
    const task = created.turn
    const input = readTurnInput(db, task.id)
    const draft = '&'.repeat(5000) + '中文进展🚀' + 'NEWEST_TAIL_SENTINEL_999'
    const baseCtx = readTaskContext(db, task)
    const blocks = await workerDelta(db, createAttachmentStore(db, workspace), task, { ...baseCtx, interruptedDraft: draft }, input, workspace, 'scope-1', 1)
    const rendered = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(rendered).toContain('NEWEST_TAIL_SENTINEL_999')
    expect(rendered).toContain('中文进展🚀')
    const draftSectionBlock = blocks.find((b) => b.type === 'text' && b.text.includes('<previous_interrupted_draft'))
    expect(draftSectionBlock && draftSectionBlock.type === 'text').toBe(true)
    const actualText = draftSectionBlock && draftSectionBlock.type === 'text' ? draftSectionBlock.text : ''
    const estimated = estimateInterruptedDraftDelta(draft)
    expect(Buffer.byteLength(estimated)).toBe(Buffer.byteLength(actualText))
  } finally {
    db.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

it('P0-3 & P1-6: invalidates session binding atomically on completeAutoDeliveredWorker even with quiescence proof, and revalidates draft on account mismatch', () => {
  const db = openDatabase(':memory:')
  const now = 1_700_000_000_000
  const epoch = 'epoch'
  const sessionId = initializePrimary(db, now)
  try {
    const created = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: randomUUID(), text: 'binding test',
    }, { now, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (created.result !== 'created') throw new Error('expected thread')
    const task = created.turn
    db.prepare("UPDATE turns SET execution_status='running', generation=1, started_at_ms=? WHERE id=?").run(now, task.id)
    const running = findTask(db, task.id)!
    const env = {
      account: 'acct-A', credential: 'cred-A', backend: 'local', cwd: '/tmp', project: null,
      reportScope: 'r1', profile: 'scoped', mcp: 'm1', digest: 'd1',
    }
    const claimed = claimWorkerBinding(db, running, 1, env, { inputDigest: 'in1', accept: () => undefined })!
    expect(claimed?.lease).toBeTruthy()
    startWorkerDelivery(db, claimed.lease, { path: 'new', sessionId: 'agy-1', providerVersion: '1', model: 'm', thought: '' })
    beginCancellation(db, running.sessionId, running.id, running.generation, now + 1000, undefined, '后台任务或审批超时')
    // Record quiescence proof BEFORE completeAutoDeliveredWorker
    recordWorkerQuiescence(db, claimed.lease, { processId: 'p1', processGeneration: 1, modelCallMs: now + 500, contextTokens: 100 })
    const settled = completeAutoDeliveredWorker(db, findTask(db, task.id)!, now + 2000, {
      text: 'auto delivered', attachments: [], autoDeliverReason: 'stale_background_after_text',
    }, true)
    expect(settled?.task.executionStatus).toBe('completed')
    const binding = db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(claimed.lease.homeScope) as { status: string; invalidation_reason: string | null }
    expect(binding.status).toBe('invalid')
    expect(binding.invalidation_reason).toBe('stale_background_auto_deliver')

    // P0-3 account mismatch check in readValidatedInterruptedDraft
    const tParent = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: randomUUID(), text: 'acct draft parent',
    }, { now: now + 3000, runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (tParent.result !== 'created') throw new Error('expected thread')
    db.prepare("UPDATE turns SET execution_status='running', generation=1, started_at_ms=? WHERE id=?").run(now + 3000, tParent.turn.id)
    const claimedP = claimWorkerBinding(db, findTask(db, tParent.turn.id)!, 1, env, { inputDigest: 'in2', accept: () => undefined })!
    startWorkerDelivery(db, claimedP.lease, { path: 'new', sessionId: 'agy-2', providerVersion: '1', model: 'm', thought: '' })
    db.prepare("UPDATE turns SET execution_status='cancelled', ended_at_ms=? WHERE id=?").run(now + 3500, tParent.turn.id)
    saveTurnSteps(db, findTask(db, tParent.turn.id)!, {
      steps: [], activeSeq: 0, truncatedCount: 0, lastDraft: { turnId: tParent.turn.id, text: 'ACCT_A_SECRET_DRAFT' },
    })
    const childAdmitted = admitTaskThreadMessage(db, tParent.turn.sessionId, {
      localId: randomUUID(), text: 'follow up',
    }, { now: now + 3600, runEpoch: epoch, maxPromptBytes })
    if (childAdmitted.result !== 'created') throw new Error('expected child turn')
    const child: TurnV2 = { ...childAdmitted.turn, parentTurnId: tParent.turn.id }
    expect(readValidatedInterruptedDraft(db, child, { account: 'acct-A', credential: 'cred-A' })).toBe('ACCT_A_SECRET_DRAFT')
    expect(readValidatedInterruptedDraft(db, child, { account: 'acct-B', credential: 'cred-A' })).toBeUndefined()
    // Missing child chain must NOT bypass chain matching!
    db.prepare('DELETE FROM task_chain_turns WHERE turn_id = ?').run(child.id)
    expect(readValidatedInterruptedDraft(db, child, { account: 'acct-A', credential: 'cred-A' })).toBeUndefined()
  } finally {
    db.close()
  }
})

it('P1-7: Broker grant idle timer renews during >20m active execution and parallel approve+deny logs approval at approve timestamp', async () => {
  vi.useFakeTimers()
  const base = 1_700_000_000_000
  vi.setSystemTime(base)
  const db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, base)
  const events = createGatewayEvents()
  const turn = beginTurnWithUserMessage(db, { sessionId, localId: randomUUID(), text: 'broker idle test', runEpoch: 'epoch', now: base }).turn!
  const approvedTimes: number[] = []
  const progress = createTurnProgress(turn, events, 2, () => Date.now(), true, undefined, undefined, (atMs) => approvedTimes.push(atMs))
  try {
    // Part A: Parallel approve(A at t1) then deny(B at t2) -> approval recorded strictly at t1!
    progress.awaitPermission('perm-a')
    progress.awaitPermission('perm-b')
    vi.advanceTimersByTime(5_000)
    const t1 = Date.now()
    progress.settlePermission('perm-a', true)
    vi.advanceTimersByTime(60_000)
    progress.settlePermission('perm-b', false)
    expect(approvedTimes).toEqual([t1])

    // Part B: Broker grant with 5s idle timeout survives 30s active execution (bounded by 60m ceiling)
    const grants = createBrokerGrants(() => true, 5_000, 1_000)
    const created = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: randomUUID(), text: 'broker grant turn',
    }, { now: base, runEpoch: 'epoch', maxPromptBytes }, { key: randomUUID() }))
    if (created.result !== 'created') throw new Error('expected thread')
    const binding: WorkbenchBinding = {
      turnId: created.turn.id, runEpoch: created.turn.runEpoch,
      executionGeneration: created.turn.generation, tools: new Map(),
    }
    const issued = grants.issue(binding, created.turn, progress, new AbortController().signal)
    const grant = grants.authenticate(`Bearer ${issued.token}`)!
    expect(grant).toBeTruthy()
    const releaseExec = progress.beginBrokerExecution()
    try {
      // Advance 30s (6x the 5s idle timeout) -> must NOT abort while broker execution is active!
      await vi.advanceTimersByTimeAsync(30_000)
      expect(grant.signal.aborted).toBe(false)
    } finally {
      releaseExec()
    }
    // Once broker execution finishes, the grant expires after its normal 5s idle window
    await vi.advanceTimersByTimeAsync(6_000)
    expect(grant.signal.aborted).toBe(true)
    await issued.revoke()
  } finally {
    progress.stop()
    db.close()
  }
})

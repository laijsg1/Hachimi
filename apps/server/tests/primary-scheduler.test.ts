import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { AgentExecutor } from '../src/acp/agent-executor.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { bootstrapPrimary, readTaskContext } from '../src/db/primary-read.ts'
import { findTask, listTaskPanel } from '../src/db/primary-tasks.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { ensureTaskChain } from '../src/db/task-chains.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRoutineScheduler } from '../src/proactive/routines.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createMemoryBudget, gatewayReserveBytes, routerReserveBytes, workerStartupPeakBytes, workerSteadyBytes } from '../src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryOrchestrator } from '../src/services/primary-orchestrator.ts'

const oneWorker = workerStartupPeakBytes + workerSteadyBytes
const poll = { timeout: 3000 }

async function setup(execute: AgentExecutor['execute'], slots?: number, memoryWorkers = 1) {
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-primary-scheduler-'))
  const db = openDatabase(':memory:')
  const epoch = 'epoch'
  const sessionId = initializePrimary(db, Date.now())
  const controller = new AbortController()
  const events = createGatewayEvents()
  const sample = { hostMemAvailable: gatewayReserveBytes + routerReserveBytes + memoryWorkers * oneWorker, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots: slots, probe: () => sample })
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), controller.signal, 60_000, () => {})
  const primary = createPrimaryOrchestrator({
    db, sessionId, epoch, events, shutdown: controller.signal, permissions, workspace, attachments: createAttachmentStore(db, workspace),
    budget, executor: { execute, async close() {} }, desktopAutomationEnabled: false, workerEnabled: true, fake: true, wakeOutbox() {},
  })
  const routines = createRoutineScheduler(db, sessionId, epoch, { admitted({ task }) { if (task) primary.publishRoutine(task) }, changed() {} })
  return {
    db, sessionId, epoch, events,
    primary,
    approvals: () => bootstrapPrimary(db, sessionId, epoch, 20, 20, Date.now()).pendingPermissions,
    enqueueRoutine(name: string) {
      const routine = routines.create({ name, prompt: name, expression: '0 9 * * *', timeZone: 'UTC' })
      const id = routines.runNow(routine.id, name)?.turnId
      if (!id) throw new Error('例程未入队')
      return () => findTask(db, id)!
    },
    workerStatuses: () => listTaskPanel(db, sessionId, 20, 0).tasks.filter(({ source }) => source === 'worker').map(({ executionStatus }) => executionStatus),
    restoreMemory() { sample.hostMemAvailable += oneWorker },
    async close() {
      controller.abort()
      permissions.close()
      try { await primary.close() }
      finally { db.close(); await rm(workspace, { force: true, recursive: true }) }
    },
  }
}

it.each(['pending', 'resolved', 'interrupted'] as const)('settles the Worker independently of its tool receipt (%s)', async (mode) => {
  const callId = randomUUID()
  const reply = '交付结果'
  const runtime = await setup(async (turn) => {
    const operation = { sessionId: turn.sessionId, toolCallId: callId }
    await turn.onUpdate({ ...operation, type: 'tool_call', kind: 'execute', status: 'in_progress' })
    if (mode === 'resolved') {
      await turn.onUpdate({ ...operation, type: 'tool_call_update', kind: 'read', status: 'completed' })
    }
    await writeFile(join(turn.cwd!, 'receipt-result.md'), 'reported contents')
    await turn.onUpdate({ sessionId: turn.sessionId, type: 'agent_message_chunk', text: `${reply}\n[报告](reports/receipt-result.md)` })
    return mode === 'interrupted' ? 'interrupted_unknown' : 'completed'
  }, 1)
  const messages: string[] = []
  const previews: string[] = []
  const subscription = runtime.events.subscribe((frame) => {
    if (frame.type === 'message.created') messages.push(frame.message.id)
    if (frame.type === 'reply.preview') previews.push(frame.text)
  }, 'active', () => true, 2)
  try {
    const { message } = runtime.primary.post({ localId: randomUUID(), text: '生成报告' }, false)
    await expect.poll(() => runtime.db.prepare("SELECT execution_status FROM turns WHERE user_message_id=? AND source='worker'")
      .get(message.id)?.execution_status, poll)
      .toBe(mode === 'interrupted' ? 'interrupted_unknown' : 'completed')
    const snapshot = bootstrapPrimary(runtime.db, runtime.sessionId, runtime.epoch, 20, 20, Date.now())
    const result = snapshot.tailMessages.find(({ kind }) => kind === 'worker_result')
    const notice = snapshot.tailMessages.find(({ kind }) => kind === 'system_notice')
    expect(snapshot.pendingReceipts).toEqual(mode === 'resolved' ? [] : [expect.objectContaining({ toolCallId: callId })])
    expect(previews.join('')).toContain(reply)
    if (mode === 'interrupted') {
      expect(result).toBeUndefined()
      expect(notice?.text).toContain('执行已隔离，有操作结果待核对（后台命令）')
    } else {
      expect(result?.text).toMatch(/^交付结果\n\[报告\]\(\/api\/attachments\//u)
      expect(result?.attachments).toEqual([expect.objectContaining({ name: 'receipt-result.md' })])
      expect(messages).toContain(result?.id)
      if (mode === 'pending') {
        expect(notice?.text).toContain('有 1 项已发起的工具操作结果待核对（后台命令）')
        expect(notice?.text).toContain('请先在操作目标处确认实际结果')
        expect(notice?.text).not.toContain(callId)
        expect(messages).toContain(notice?.id)
      } else expect(notice).toBeUndefined()
    }
  } finally {
    subscription.close()
    await runtime.close()
  }
})

it('holds a cancelled routine’s slot through isolated quiescence after cancelling its pending approval', async () => {
  const quiescence = Promise.withResolvers<void>()
  const starts: string[] = []
  const runtime = await setup(async (turn) => {
    starts.push(turn.text)
    if (turn.text !== 'routine awaiting approval') return 'completed'
    const decision = await turn.onPermission({ sessionId: turn.sessionId,
      toolCall: { toolCallId: 'slow-permission', kind: 'execute', title: 'Check with user' },
      options: [{ kind: 'allow_once', optionId: 'once' }],
    }, turn.signal)
    expect(decision).toEqual({ outcome: 'cancelled' })
    turn.onIsolated?.(quiescence.promise)
    return 'cancelled'
  }, 1)
  try {
    const routine = runtime.enqueueRoutine('routine awaiting approval')
    await expect.poll(() => runtime.approvals().length, poll).toBe(1)
    const nextRoutine = runtime.enqueueRoutine('next routine')
    runtime.primary.post({ localId: 'queued-user', text: 'queued user' }, false)
    const { id, generation } = routine()
    expect(runtime.primary.stop(id, generation).executionStatus).toBe('cancelling')
    await expect.poll(() => routine().executionStatus, poll).toBe('interrupted_unknown')
    expect(runtime.approvals()).toEqual([])
    expect(runtime.workerStatuses()).toEqual(['queued'])
    expect(nextRoutine().executionStatus).toBe('queued')
    expect(starts).toEqual(['routine awaiting approval'])
    quiescence.resolve()
    await expect.poll(() => starts, poll).toEqual(['routine awaiting approval', 'queued user', 'next routine'])
  } finally {
    quiescence.resolve()
    await runtime.close()
  }
})

it('shares the background reservation with a heartbeat and admits the queued user when the watchdog sees memory recover', async () => {
  const heartbeatGate = Promise.withResolvers<void>()
  const userGate = Promise.withResolvers<void>()
  const starts: string[] = []
  const runtime = await setup(async ({ text }) => {
    starts.push(text)
    if (text === 'queued user') await userGate.promise
    return 'completed'
  }, 2)
  const heartbeat = runtime.primary.deferHeartbeat('primary', async () => {
    starts.push('heartbeat')
    await heartbeatGate.promise
  })
  try {
    await expect.poll(() => starts, poll).toEqual(['heartbeat'])
    const routine = runtime.enqueueRoutine('queued routine')
    runtime.primary.post({ localId: 'memory-user', text: 'queued user' }, false)
    expect(runtime.workerStatuses()).toEqual(['queued'])
    expect(routine().executionStatus).toBe('queued')
    runtime.restoreMemory()
    await expect.poll(() => starts, poll).toEqual(['heartbeat', 'queued user'])
    expect(runtime.workerStatuses()).toEqual(['running'])
    expect(routine().executionStatus).toBe('queued')
    userGate.resolve()
    await expect.poll(() => runtime.workerStatuses(), poll).toEqual([])
    expect(routine().executionStatus).toBe('queued')
    heartbeatGate.resolve()
    await heartbeat
    await expect.poll(() => routine().executionStatus, poll).toBe('completed')
    expect(starts).toEqual(['heartbeat', 'queued user', 'queued routine'])
  } finally {
    userGate.resolve()
    heartbeatGate.resolve()
    await runtime.close()
  }
})

it('runs a queued routine on a single slot when a queued user worker is locked by a draining chain', async () => {
  const starts: string[] = []
  const runtime = await setup(async ({ text }) => {
    starts.push(text)
    return 'completed'
  }, 1)
  try {
    const now = Date.now()
    const created = transaction(runtime.db, () => createTaskThreadInTransaction(runtime.db, runtime.sessionId, {
      localId: 'locked-thread', text: 'locked worker',
    }, { now, runEpoch: runtime.epoch, maxPromptBytes: 100_000 }, { key: 'locked-k' }))
    if (created.result !== 'created') throw new Error('expected thread')
    const chainId = ensureTaskChain(runtime.db, created.turn)!
    runtime.db.prepare(`
      INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,tool_profile,mcp_signature,environment_digest,status,owner_turn_id,owner_generation,owner_epoch)
      VALUES (?,?,'acc','cred','local','/tmp','scoped','mcp','dig','draining',?,1,?)
    `).run(randomUUID(), chainId, created.turn.id, runtime.epoch)
    const routine = runtime.enqueueRoutine('unblocked routine')
    await expect.poll(() => routine().executionStatus, poll).toBe('completed')
    expect(starts).toEqual(['unblocked routine'])
    expect(findTask(runtime.db, created.turn.id)?.executionStatus).toBe('queued')
  } finally {
    await runtime.close()
  }
})

it('commits a drained end_turn racing a text interrupt and runs exactly one independent follow-up', async () => {
  const first = randomUUID(), follow = randomUUID(), answer = randomUUID(), secondAnswer = randomUUID()
  const ready = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const requests: string[] = []
  const runtime = await setup(async turn => {
    requests.push(turn.text)
    if (turn.text === first) {
      await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: answer })
      ready.resolve()
      await finish.promise
      turn.onEndTurn?.()
      return 'cancelled'
    }
    await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: secondAnswer })
    return 'completed'
  }, 1)
  try {
    const { db, sessionId, epoch, primary } = runtime
    const options = { now: Date.now(), runEpoch: epoch, maxPromptBytes: 100_000 }
    const initial = transaction(db, () => createTaskThreadInTransaction(db, sessionId, { localId: randomUUID(), text: first },
      options, { key: randomUUID() }))
    if (initial.result !== 'created') throw Error(initial.result)
    primary.threadAdmitted(initial)
    await ready.promise
    const id = initial.taskThread.sessionId
    const next = admitTaskThreadMessage(db, id, { localId: randomUUID(), text: follow, interrupt: true }, options)
    if (next.result !== 'created') throw Error(next.result)
    expect(next.message.turnId).toBe(initial.turn.id)
    primary.threadAdmitted(next)
    expect(findTask(db, initial.turn.id)?.executionStatus).toBe('cancelling')
    finish.resolve()
    const results = () => db.prepare("SELECT turn_id,text FROM messages WHERE session_id=? AND kind='worker_result' ORDER BY seq").all(id)
    await expect.poll(() => results().map(row => row.text), poll).toEqual([answer, secondAnswer])
    expect(requests).toEqual([first, follow])
    const successor = findTask(db, String(results()[1]!.turn_id))!
    expect(successor).toMatchObject({ parentTurnId: null, userMessageId: next.message.id, executionStatus: 'completed' })
    expect(readTaskContext(db, successor).history.filter(entry => entry.text === answer)).toEqual([{ role: 'assistant', text: answer }])
    expect(findTask(db, initial.turn.id)?.executionStatus).toBe('completed')
  } finally { finish.resolve(); await runtime.close() }
})

it('scales concurrent subsessions dynamically by live memory without a static 2-slot cap', async () => {
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const started: string[] = []
  const runtime = await setup(async (turn) => {
    started.push(turn.text)
    const gate = gates.get(turn.text)
    if (gate) await gate.promise
    await turn.onUpdate({ type: 'agent_message_chunk', sessionId: turn.sessionId, text: 'done:' + turn.text })
    return 'completed'
  }, undefined, 3)
  try {
    const { db, sessionId, epoch, primary } = runtime
    expect(primary.workerSlots).toBe(3)
    const options = { now: Date.now(), runEpoch: epoch, maxPromptBytes: 100_000 }
    const ids: string[] = []
    for (const label of ['t1', 't2', 't3', 't4']) {
      gates.set(label, Promise.withResolvers<void>())
      const created = transaction(db, () => createTaskThreadInTransaction(db, sessionId, { localId: randomUUID(), text: label },
        options, { key: randomUUID() }))
      if (created.result !== 'created') throw Error(created.result)
      ids.push(created.turn.id)
      primary.threadAdmitted(created)
    }
    await expect.poll(() => started.length, poll).toBe(3)
    expect(ids.slice(0, 3).map((id) => findTask(db, id)?.executionStatus)).toEqual(['running', 'running', 'running'])
    expect(findTask(db, ids[3]!)?.executionStatus).toBe('queued')
    gates.get('t1')!.resolve()
    await expect.poll(() => findTask(db, ids[3]!)?.executionStatus, poll).toBe('running')
    for (const gate of gates.values()) gate.resolve()
    await expect.poll(() => ids.every((id) => findTask(db, id)?.executionStatus === 'completed'), poll).toBe(true)
  } finally {
    for (const gate of gates.values()) gate.resolve()
    await runtime.close()
  }
})

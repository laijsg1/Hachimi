import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrimaryMessageRequest } from '@hachimi/protocol'
import { expect, it, vi } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { modelArmStats, recordModelAttempt } from '../src/db/model-arm-stats.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readFrozenContext, readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { routerHandoffs } from '../src/db/router-context.ts'
import { beginRouterVerification, readRouterCheck } from '../src/db/router-checks.ts'
import { commitRouterMutation, mutationKey, readRouterDecision } from '../src/db/router-decisions.ts'
import { finishRouterVerification } from '../src/db/router-verification-commit.ts'
import { readRouterIntentInput } from '../src/db/router-intent-input.ts'
import { createSession, listMessagesV2 } from '../src/db/sessions.ts'
import { beginCancellation, recordOperation, settleCancellation } from '../src/db/steering.ts'
import { cancelTaskInTransaction } from '../src/db/task-cancellation.ts'
import { taskChainId } from '../src/db/task-chains.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { dispatchInTransaction } from '../src/db/worker-dispatches.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { isRouterControlCommand } from '../src/router-control.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { verifyRouterIntent } from '../src/services/router-intent-guard.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'
import { createVaultStore } from '../src/security/vault-store.ts'

const microUsage = { role: 'micro', origin: 'router_intent' } as const

function setup(db: ReturnType<typeof openDatabase>) {
  const sessionId = initializePrimary(db, 1)
  let seq = 0
  const admit = (text: string, options?: { deterministic?: boolean; replyToMessageId?: string }) => {
    const req: PrimaryMessageRequest = { localId: 'loc-' + (++seq), text, replyToMessageId: options?.replyToMessageId }
    const res = admitPrimaryMessage(db, sessionId, req, {
      now: 100 + seq, runEpoch: 'epoch', deterministic: options?.deterministic ?? false, desktop: false, maxPromptBytes,
    })
    if (res.result !== 'created') throw new Error('admit failed')
    return res
  }
  const claim = (lane: 'router' | 'worker') => {
    const task = claimTask(db, sessionId, lane, 'epoch', lane === 'router' ? 2000 : 300)
    if (!task) throw new Error('expected task on ' + lane)
    return task
  }
  const settleWorker = (text: string, reply = 'Worker finished') => {
    admit(text, { deterministic: true })
    const worker = claim('worker')
    const settled = completeTask(db, worker, 'completed', 400, null, { text: reply, attachments: [] })!
    return { worker, message: settled.message!, chainId: taskChainId(db, worker.id)! }
  }
  return { sessionId, admit, claim, settleWorker }
}

it('A4c: attaches chainId in routerHandoffs & settledWorker, validates target chain in dispatchInTransaction, and excludes wrong_chain handbacks', () => {
  using db = openDatabase(':memory:')
  const h = setup(db)
  const first = h.settleWorker('Analyze repo A', 'Repo A summary')
  const thread = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId, {
    localId: 'thread-1', title: 'Thread', text: 'Thread task',
  }, { now: 410, runEpoch: 'epoch', maxPromptBytes: 10_000 }, { key: 'th-1' }))
  if (thread.result !== 'created') throw new Error('thread failed')
  const threadWorker = claimTask(db, h.sessionId, 'worker', 'epoch', 411)!
  completeTask(db, threadWorker, 'completed', 412, null, { text: 'Thread done', attachments: [] })

  const handoffs = routerHandoffs(db, h.sessionId, 999, 999, { seq: 0, settled: 0 }, true)
  const mainHandoff = handoffs.find((item) => item.workerTurnId === first.worker.id)
  const threadHandoff = handoffs.find((item) => item.workerTurnId === threadWorker.id)
  expect(mainHandoff?.chainId).toBe(first.chainId)
  expect(threadHandoff?.chainId).toBeUndefined()

  // Quoting settled worker populates settledWorker without skipping Router.
  const followup = h.admit('Compare with repo B', { replyToMessageId: first.message.id })
  expect(followup.turn.executionStatus).toBe('queued')
  expect(followup.turn.source).toBe('router')
  const frozen = readFrozenContext(db, followup.turn.id)
  expect(frozen.replyTo?.settledWorker).toEqual({
    turnId: first.worker.id, chainId: first.chainId, status: 'completed',
  })

  // mutationKey includes chainId & continueTurnId.
  const base = { action: 'dispatch_worker' as const, callId: 'c1', opening: '', input: { dispatchKey: 'k', title: 'T', instruction: 'I' } }
  expect(mutationKey(base).digest).not.toBe(mutationKey({ ...base, input: { ...base.input, chainId: first.chainId } }).digest)
  expect(mutationKey(base).digest).not.toBe(mutationKey({ ...base, input: { ...base.input, continueTurnId: first.worker.id } }).digest)

  const router = h.claim('router')
  // Rejects mismatched chainId + continueTurnId, foreign session, task-thread chain, and non-existent chain.
  const other = h.settleWorker('Other chain', 'Other done')
  const foreign = createSession(db, 'foreign', 500)
  db.prepare("INSERT INTO messages(id,session_id,seq,role,text,attachments,created_at_ms) VALUES ('fm',?,1,'user','f','[]',500)").run(foreign.id)
  db.prepare("INSERT INTO turns(id,session_id,user_message_id,source,title,execution_status,generation,input_watermark_seq,memory_revision,run_epoch,queued_at_ms,started_at_ms,ended_at_ms) VALUES ('ft',?,'fm','worker','F','completed',1,1,1,'epoch',500,500,500)").run(foreign.id)
  db.prepare("INSERT INTO task_chains(id,primary_session_id,thread_session_id,root_turn_id) VALUES (?,?,NULL,'ft')").run(randomUUID(), foreign.id)
  const foreignChain = String(db.prepare('SELECT id FROM task_chains WHERE primary_session_id = ?').get(foreign.id)?.id)
  const threadChain = taskChainId(db, threadWorker.id)!

  transaction(db, () => {
    expect(dispatchInTransaction(db, router, 'bad-1', { ...base.input, chainId: randomUUID() }, 510)).toBeUndefined()
    expect(dispatchInTransaction(db, router, 'bad-2', { ...base.input, chainId: foreignChain }, 510)).toBeUndefined()
    expect(dispatchInTransaction(db, router, 'bad-3', { ...base.input, chainId: threadChain }, 510)).toBeUndefined()
    expect(dispatchInTransaction(db, router, 'bad-4', { ...base.input, chainId: first.chainId, continueTurnId: other.worker.id }, 510)).toBeUndefined()
  })

  // Rejects wrong_chain handback for current origin, active turns, busy bindings, and pending steers.
  db.prepare(`INSERT INTO worker_handbacks(id,worker_turn_id,worker_generation,chain_id,primary_session_id,origin_user_message_id,reason,summary,router_turn_id,created_at_ms)
    VALUES ('hb-1',?,1,?,?,?,'wrong_chain','wrong',?,520)`).run(first.worker.id, first.chainId, h.sessionId, followup.message.id, router.id)
  transaction(db, () => {
    expect(dispatchInTransaction(db, router, 'hb', { ...base.input, chainId: first.chainId }, 521)).toBeUndefined()
  })
  db.prepare('DELETE FROM worker_handbacks').run()

  // Active turn on target chain blocks continuation.
  const busy = h.admit('Active on other chain', { deterministic: true })
  const busyWorker = h.claim('worker')
  const busyChain = taskChainId(db, busyWorker.id)!
  transaction(db, () => {
    expect(dispatchInTransaction(db, router, 'busy-turn', { ...base.input, chainId: busyChain }, 522)).toBeUndefined()
  })

  // Busy binding on target chain blocks continuation.
  db.prepare(`INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,tool_profile,mcp_signature,environment_digest,status,owner_turn_id,owner_generation,owner_epoch)
    VALUES (?,?,'acc','cred','local','/tmp','scoped','mcp','dig','busy',?,1,'epoch')`).run(randomUUID(), first.chainId, first.worker.id)
  transaction(db, () => {
    expect(dispatchInTransaction(db, router, 'busy-bind', { ...base.input, chainId: first.chainId }, 523)).toBeUndefined()
  })
  db.prepare('DELETE FROM session_bindings').run()

  // Pending steer on target chain blocks continuation.
  db.prepare(`INSERT INTO steer_queue(id,target_turn_id,expected_generation,instruction,kind,status,created_at_ms,updated_at_ms)
    VALUES ('sq-block',?,1,'pending','steer','pending',524,524)`).run(first.worker.id)
  transaction(db, () => {
    expect(dispatchInTransaction(db, router, 'pending-steer', { ...base.input, chainId: first.chainId }, 524)).toBeUndefined()
  })
  db.prepare("DELETE FROM steer_queue WHERE id = 'sq-block'").run()

  // Valid continuation succeeds, sets target_chain_id, and shares the original task_chains id.
  const continued = transaction(db, () => dispatchInTransaction(db, router, 'ok-continue', {
    ...base.input, chainId: first.chainId, continueTurnId: first.worker.id,
  }, 530))!
  expect(continued).toBeDefined()
  expect(taskChainId(db, continued.id)).toBe(first.chainId)
  expect(db.prepare('SELECT target_chain_id FROM worker_dispatches WHERE worker_turn_id = ?').get(continued.id))
    .toEqual({ target_chain_id: first.chainId })
  const claimed = claimTask(db, h.sessionId, 'worker', 'epoch', 531)!
  expect(claimed.id).toBe(continued.id)
  expect(taskChainId(db, claimed.id)).toBe(first.chainId)
})

it('A4c: workerDelta includes advisory router_subtask_brief and batchSources when not steer/append', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a4c-delta-'))
  try {
    using db = openDatabase(':memory:')
    const h = setup(db)
    const attachments = createAttachmentStore(db, dir)
    const m1 = h.admit('First question in batch')
    const m2 = h.admit('Second question in batch')
    const leader = claimTask(db, h.sessionId, 'router', 'epoch', m2.message.createdAtMs + 1001)!
    expect(leader.id).toBe(m2.turn.id)
    const dispatched = commitRouterMutation(db, leader, {
      action: 'dispatch_worker', callId: 'b', opening: '',
      input: { dispatchKey: 'b', title: 'Batch', instruction: 'Summarize both questions carefully' },
    }, 5000)!
    const worker = claimTask(db, h.sessionId, 'worker', 'epoch', 5001)!
    expect(worker.id).toBe(dispatched.worker!.id)
    const ctx = readTaskContext(db, worker)
    const input = readTurnInput(db, worker.id)
    const delta = await workerDelta(db, attachments, worker, ctx, input, dir, worker.id, worker.inputWatermarkSeq)
    const deltaPostCompact = await workerDelta(db, attachments, worker, ctx, input, dir, worker.id, worker.inputWatermarkSeq, undefined, false, false, true)
    const cold = await workerPrompt(db, dir, attachments, worker, input, worker.id)
    const ordinaryText = delta.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    expect(ordinaryText).not.toContain('默认把完整答复、关键证据及来源链接直接写在对话中')
    for (const prompt of [cold, deltaPostCompact]) {
      const instructions = prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
      expect(instructions).toContain('默认把完整答复、关键证据及来源链接直接写在对话中')
      expect(instructions).toContain('仅在认证用户原文或本轮用户追加指令明确要求文件')
      expect(instructions).toContain('优先用原生 search_web 搜索、read_url_content 直接读取')
    }
    const texts = delta.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    expect(texts.some((b) => b._meta?.['hachimi/context'] === 'dispatch' && b.text.includes('Summarize both questions carefully'))).toBe(true)
    expect(texts.some((b) => b._meta?.['hachimi/context'] === 'origin-instructions')).toBe(true)
    expect(texts.filter((b) => b._meta?.['hachimi/context'] === 'origin').map((b) => b.text)).toEqual([
      'First question in batch', 'Second question in batch',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([
  { readPublicUrl: false, browser: false, discovery: undefined },
  { readPublicUrl: true, browser: false, discovery: false },
  { readPublicUrl: false, browser: true, discovery: true },
  { readPublicUrl: true, browser: true, discovery: true },
])('describes only mounted research and discovery tools in cold and warm prompts (%o)', async ({ readPublicUrl, browser, discovery }) => {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-research-prompt-'))
  try {
    using db = openDatabase(':memory:')
    const h = setup(db)
    h.admit('Research a public project', { deterministic: true })
    const worker = h.claim('worker')
    const input = readTurnInput(db, worker.id)
    const context = readTaskContext(db, worker)
    const attachments = createAttachmentStore(db, dir)
    const omitted = { count: 3, toolkits: ['Research'], discovery }
    const cold = await workerPrompt(db, dir, attachments, worker, input, worker.id, false, browser, false,
      undefined, context, omitted, undefined, undefined, undefined, undefined, false, readPublicUrl)
    const warmOrdinary = await workerDelta(db, attachments, worker, context, input, dir, worker.id, worker.inputWatermarkSeq, omitted, readPublicUrl, browser, false)
    const warmPostCompact = await workerDelta(db, attachments, worker, context, input, dir, worker.id, worker.inputWatermarkSeq, omitted, readPublicUrl, browser, true)
    const ordinaryText = warmOrdinary.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    expect(ordinaryText).not.toContain('read_public_url')
    expect(ordinaryText).not.toContain('browser_')
    expect(ordinaryText).toContain('已省略 3 个未挂载连接器工具（涉及：Research）')
    for (const blocks of [cold, warmPostCompact]) {
      const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
      expect(text.includes('read_public_url')).toBe(readPublicUrl)
      expect(text.includes('browser_')).toBe(browser)
      expect(text).toContain('已省略 3 个未挂载连接器工具（涉及：Research）')
      for (const tool of ['list_connector_tools', 'get_connector_tool', 'call_connector_tool']) {
        expect(text.includes(tool)).toBe(Boolean(discovery))
      }
      expect(text.includes('若任务确需使用被省略的工具，请告知用户。')).toBe(!discovery)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('E: append_worker verifies excerpt, skips corrected arm penalty, continues generation+1 on same chain with preserved instruction, and handles unknown ops', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e-append-'))
  try {
    using db = openDatabase(':memory:')
    const h = setup(db)
    const attachments = createAttachmentStore(db, dir)
    expect(isRouterControlCommand('/append something')).toBe(false)

    // Seed an active worker with a recorded model attempt.
    h.admit('Research company X financials', { deterministic: true })
    const worker = h.claim('worker')
    const chainId = taskChainId(db, worker.id)!
    const origInstruction = readTurnInput(db, worker.id).instruction
    const arm = { modelId: 'gemini-4-neon', thoughtLevel: 'medium' }
    expect(recordModelAttempt(db, worker, { ...arm, routingMode: 'auto', attemptNo: 1 }, '1.0', 350)).toBe(true)
    const beforeStats = modelArmStats(db, arm)

    // User sends natural-language append request.
    h.admit('顺便也查一下它的现金流和负债')
    const router = h.claim('router')
    const source = readRouterIntentInput(db, router)
    const { tool } = createRouterTools(db, router, {
      maxSettledOrder: 0, source, signal: new AbortController().signal, opening: () => '', onMutation() {},
    })
    expect(await tool({
      name: 'append_worker', callId: 'app-1',
      input: { expectedTurnId: worker.id, expectedGeneration: 1, instruction: '也查一下它的现金流和负债' },
    })).toEqual({ status: 'pending_verification' })

    const lease = beginRouterVerification(db, router, 400)!
    // Forged excerpt is blocked; valid excerpt verifies as 'append'.
    const forged = await verifyRouterIntent(lease.input!, new AbortController().signal,
      () => ({ intent: 'append', targetTurnId: worker.id, instruction: 'not in message' }), microUsage)
    expect(forged).toEqual({ outcome: 'blocked' })
    const valid = await verifyRouterIntent(lease.input!, new AbortController().signal,
      () => ({ intent: 'append', targetTurnId: worker.id, instruction: '也查一下它的现金流和负债' }), microUsage)
    expect(valid).toMatchObject({ outcome: 'control', control: { intent: 'append', turnId: worker.id, generation: 1, instruction: '也查一下它的现金流和负债' } })

    const done = finishRouterVerification(db, router, 410, { decision: valid, lease: lease.lease, fallback: false })
    expect(done?.result?.settlement?.message?.text).toBe('已提交追加信息请求。')
    expect(readRouterDecision(db, router.id)).toMatchObject({ phase: 'committed', committed_action: 'append_worker' })
    expect(readRouterCheck(db, router)).toMatchObject({ state: 'done', verdict: 'append' })
    expect(db.prepare('SELECT kind, instruction FROM steer_queue WHERE target_turn_id = ?').get(worker.id))
      .toEqual({ kind: 'append', instruction: '也查一下它的现金流和负债' })
    // append_worker must NOT apply 'corrected' penalty to model arm stats!
    expect(modelArmStats(db, arm)).toEqual(beforeStats)
    expect(db.prepare("SELECT count(*) AS n FROM model_arm_feedback WHERE turn_id = ? AND signal_kind = 'corrected'").get(worker.id)).toEqual({ n: 0 })

    // Clean cancellation produces generation+1 successor on the same chain with preserved instruction.
    const settled = settleCancellation(db, done!.cancellation!.task, 420, 'epoch', true)!
    const successor = settled.successor!
    expect(successor.generation).toBe(2)
    expect(taskChainId(db, successor.id)).toBe(chainId)
    expect(readTurnInput(db, successor.id).instruction).toBe(origInstruction)

    const ctx = readTaskContext(db, successor)
    expect(ctx.steer).toBeUndefined()
    expect(ctx.append).toBe('也查一下它的现金流和负债')

    // Warm delta injects only append segment (plus confirmed ops if any); cold prompt keeps origin + capsule + append.
    const delta = await workerDelta(db, attachments, successor, ctx, readTurnInput(db, successor.id), dir, successor.id, successor.inputWatermarkSeq)
    const deltaTexts = delta.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    expect(deltaTexts.some((b) => b._meta?.['hachimi/context'] === 'append' && b.text === '也查一下它的现金流和负债')).toBe(true)
    expect(deltaTexts.some((b) => b._meta?.['hachimi/context'] === 'origin')).toBe(false)

    const cold = await workerPrompt(db, dir, attachments, successor, readTurnInput(db, successor.id), successor.id, false, false, false, undefined, ctx, undefined, undefined, '{"turnId":"prev"}')
    const coldTexts = cold.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    expect(coldTexts.some((b) => b._meta?.['hachimi/context'] === 'worker-handoff')).toBe(true)
    expect(coldTexts.some((b) => b._meta?.['hachimi/context'] === 'origin' && b.text.includes('Research company X financials'))).toBe(true)
    expect(coldTexts.some((b) => b._meta?.['hachimi/context'] === 'append' && b.text.includes('也查一下它的现金流和负债'))).toBe(true)

    // primary-worker selectionMessage concatenates original + append.
    const controller = new AbortController()
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), controller.signal, 60_000, () => {})
    const keysPath = join(dir, 'vault.keys.json')
    writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const broker = await createMcpBroker({ db, runEpoch: 'epoch', events, permissions, vault: createVaultStore(dir, keysPath) })
    try {
      broker.connectAccount({ id: 'acc-1', connectionId: 'conn-1', label: 'A', endpoint: 'https://example.test/mcp' }, [
        { name: 'read_a', description: 'Read A', action: 'Read A', access: 'read', inputSchema: { type: 'object' } },
      ], Buffer.from('tok'))
      const pickSpy = vi.spyOn(broker, 'pickTools')
      const primaryWorker = createPrimaryWorker({
        db, workspace: dir, attachments, events, permissions,
        executor: { execute: async () => 'completed', async close() {} },
        desktopAutomationEnabled: false, fake: false, broker,
        modelRouter: new AdaptiveModelRouter(db, () => 0.5),
        workerBrokerAccess: () => [{ accountId: 'acc-1', grantedTools: ['read_a'] }],
      })
      const running = claimTask(db, h.sessionId, 'worker', 'epoch', 430)!
      await primaryWorker.execute(running, controller.signal, { drained: true })
      completeTask(db, running, 'completed', 440, null, { text: 'gen 2 done', attachments: [] })
      expect(pickSpy).toHaveBeenCalledTimes(1)
      expect(pickSpy.mock.calls[0]?.[2]).toContain('Research company X financials')
      expect(pickSpy.mock.calls[0]?.[2]).toContain('也查一下它的现金流和负债')
    } finally {
      controller.abort()
      permissions.close()
      await broker.close()
    }

    // Unknown external write on an append-pending worker holds steer_queue as needs_review and creates no successor.
    h.admit('Write something external', { deterministic: true })
    const third = h.claim('worker')
    db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(third.id)
    recordOperation(db, third, 'op-unknown', 'POST /items', 'dispatched_unknown', 500)
    const cancelled = beginCancellation(db, h.sessionId, third.id, 1, 510, '顺便更新备注', undefined, )!
    // Mark as append in steer_queue to test append held path cleanly.
    db.prepare("UPDATE steer_queue SET kind = 'append' WHERE target_turn_id = ? AND status = 'pending'").run(third.id)
    const held = settleCancellation(db, cancelled.task, 520, 'epoch', true)!
    expect(held.successor).toBeUndefined()
    expect(held.heldSteerInstruction).toBe('顺便更新备注')
    expect(db.prepare('SELECT status, kind FROM steer_queue WHERE target_turn_id = ?').get(third.id)).toEqual({ status: 'needs_review', kind: 'append' })
    expect(listMessagesV2(db, h.sessionId, { limit: 50 }).find((m) => m.id === held.message?.id)?.text).toContain('追加信息指令')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('R6: queues rapid double-append and append-then-steer while target is in cancelling and delivers all in order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r6-cancelling-queue-'))
  try {
    using db = openDatabase(':memory:')
    const h = setup(db)
    const attachments = createAttachmentStore(db, dir)

    // Case 1: rapid double-append via Router mutations while target is in cancelling.
    h.admit('Original research task', { deterministic: true })
    const w1 = h.claim('worker')
    const origInstruction = readTurnInput(db, w1.id).instruction

    const req1 = h.admit('First append item')
    const r1 = h.claim('router')
    const first = commitRouterMutation(db, r1, {
      action: 'append_worker', callId: 'c-app-1', turnId: w1.id, generation: 1,
      instruction: 'First append item', sourceMessageId: req1.message.id,
    }, 600)
    expect(first?.cancellation?.task.executionStatus).toBe('cancelling')
    expect(first?.result).toEqual({ turnId: w1.id, generation: 1, status: 'cancelling' })

    const req2 = h.admit('Second append item')
    const r2 = h.claim('router')
    const second = commitRouterMutation(db, r2, {
      action: 'append_worker', callId: 'c-app-2', turnId: w1.id, generation: 1,
      instruction: 'Second append item', sourceMessageId: req2.message.id,
    }, 605)
    expect(second?.cancellation?.task.executionStatus).toBe('cancelling')
    expect(second?.cancellation?.permissions).toEqual([])
    expect(second?.result).toEqual({ turnId: w1.id, generation: 1, status: 'cancelling' })

    const settled1 = settleCancellation(db, first!.cancellation!.task, 610, 'epoch', true)!
    const gen2 = settled1.successor!
    expect(gen2.generation).toBe(2)
    expect(readTurnInput(db, gen2.id).instruction).toBe(origInstruction)

    const ctx1 = readTaskContext(db, gen2)
    expect(ctx1.steer).toBeUndefined()
    expect(ctx1.append).toBe('First append item\n\nSecond append item')
    const delta1 = await workerDelta(db, attachments, gen2, ctx1, readTurnInput(db, gen2.id), dir, gen2.id, gen2.inputWatermarkSeq)
    const delta1Texts = delta1.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    expect(delta1Texts.some((b) => b._meta?.['hachimi/context'] === 'append' && b.text === 'First append item\n\nSecond append item')).toBe(true)
    const gen2Claimed = claimTask(db, h.sessionId, 'worker', 'epoch', 620)!
    completeTask(db, gen2Claimed, 'completed', 630, null, { text: 'gen2 complete', attachments: [] })

    // Case 2: append-then-steer while target is in cancelling.
    h.admit('Another worker task', { deterministic: true })
    const w2 = h.claim('worker')
    const req3 = h.admit('Keep this extra check')
    const r3 = h.claim('router')
    const app = commitRouterMutation(db, r3, {
      action: 'append_worker', callId: 'c-app-3', turnId: w2.id, generation: 1,
      instruction: 'Keep this extra check', sourceMessageId: req3.message.id,
    }, 700)
    expect(app?.cancellation?.task.executionStatus).toBe('cancelling')

    const req4 = h.admit('Switch primary focus to Q4')
    const r4 = h.claim('router')
    const str = commitRouterMutation(db, r4, {
      action: 'steer_worker', callId: 'c-str-1', turnId: w2.id, generation: 1,
      instruction: 'Switch primary focus to Q4', sourceMessageId: req4.message.id,
    }, 705)
    expect(str?.cancellation?.task.executionStatus).toBe('cancelling')
    expect(str?.cancellation?.permissions).toEqual([])

    const settled2 = settleCancellation(db, str!.cancellation!.task, 710, 'epoch', true)!
    const w2Gen2 = settled2.successor!
    expect(w2Gen2.generation).toBe(2)
    expect(readTurnInput(db, w2Gen2.id).instruction).toBe('Switch primary focus to Q4')

    const ctx2 = readTaskContext(db, w2Gen2)
    expect(ctx2.steer).toBe('Switch primary focus to Q4')
    expect(ctx2.append).toBe('Keep this extra check')

    const delta2 = await workerDelta(db, attachments, w2Gen2, ctx2, readTurnInput(db, w2Gen2.id), dir, w2Gen2.id, w2Gen2.inputWatermarkSeq)
    const delta2Texts = delta2.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    expect(delta2Texts.some((b) => b._meta?.['hachimi/context'] === 'steer' && b.text === 'Switch primary focus to Q4')).toBe(true)
    expect(delta2Texts.some((b) => b._meta?.['hachimi/context'] === 'append' && b.text === 'Keep this extra check')).toBe(true)

    const cold2 = await workerPrompt(db, dir, attachments, w2Gen2, readTurnInput(db, w2Gen2.id), w2Gen2.id, false, false, false, undefined, ctx2)
    const cold2Texts = cold2.filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    expect(cold2Texts.some((b) => b._meta?.['hachimi/context'] === 'steer' && b.text.includes('Switch primary focus to Q4'))).toBe(true)
    expect(cold2Texts.some((b) => b._meta?.['hachimi/context'] === 'append' && b.text.includes('Keep this extra check'))).toBe(true)
    const w2Claimed = claimTask(db, h.sessionId, 'worker', 'epoch', 720)!
    completeTask(db, w2Claimed, 'completed', 730, null, { text: 'w2 complete', attachments: [] })

    // Case 3 (P1-9): stacked append + steer held on uncertain external op surfaces ALL instructions in order.
    h.admit('Run external write task', { deterministic: true })
    const w3 = h.claim('worker')
    recordOperation(db, w3, 'op-uncertain-1', 'POST /items', 'dispatched_unknown', 800)

    const req5 = h.admit('Append extra metric')
    const r5 = h.claim('router')
    const heldApp = commitRouterMutation(db, r5, {
      action: 'append_worker', callId: 'c-app-held', turnId: w3.id, generation: 1,
      instruction: 'Append extra metric', sourceMessageId: req5.message.id,
    }, 810)!
    expect(heldApp.cancellation?.task.executionStatus).toBe('cancelling')

    const req6 = h.admit('Redirect to Q4')
    const r6 = h.claim('router')
    const heldStr = commitRouterMutation(db, r6, {
      action: 'steer_worker', callId: 'c-str-held', turnId: w3.id, generation: 1,
      instruction: 'Redirect to Q4', sourceMessageId: req6.message.id,
    }, 815)!
    expect(heldStr.cancellation?.task.executionStatus).toBe('cancelling')

    const heldResult = settleCancellation(db, heldStr.cancellation!.task, 820, 'epoch', true)!
    expect(heldResult.successor).toBeUndefined()
    expect(heldResult.heldSteerInstruction).toBe('Append extra metric\n\nRedirect to Q4')
    expect(db.prepare('SELECT kind, instruction, status FROM steer_queue WHERE target_turn_id = ? ORDER BY created_at_ms ASC, rowid ASC').all(w3.id)).toEqual([
      { kind: 'append', instruction: 'Append extra metric', status: 'needs_review' },
      { kind: 'steer', instruction: 'Redirect to Q4', status: 'needs_review' },
    ])
    const noticeText = listMessagesV2(db, h.sessionId, { limit: 100 }).find((m) => m.id === heldResult.message?.id)?.text ?? ''
    expect(noticeText).toContain('追加信息指令「Append extra metric」')
    expect(noticeText).toContain('改向指令「Redirect to Q4」')
    expect(noticeText.indexOf('Append extra metric')).toBeLessThan(noticeText.indexOf('Redirect to Q4'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each([true, false])('orders verified controls by user sequence and fences a late steer after stop (stop=%s)', (stop) => {
  using db = openDatabase(':memory:')
  const h = setup(db)
  h.admit('work', { deterministic: true })
  const worker = h.claim('worker')
  const first = h.admit('first').message
  const second = h.admit('second').message
  const change = (instruction: string, sourceMessageSeq: number) => transaction(db, () =>
    cancelTaskInTransaction(db, h.sessionId, worker.id, worker.generation, 3, { instruction, sourceMessageSeq }))
  expect(change(second.text, second.seq)).toBeDefined()
  expect(change(first.text, first.seq)).toBeDefined()
  if (stop) {
    for (let i = 0; i < 2; i++) expect(beginCancellation(db, h.sessionId, worker.id, worker.generation, 4)).toBeDefined()
    expect(change('late verification', second.seq)).toBeUndefined()
    expect(db.prepare("SELECT count(*) AS n FROM steer_queue WHERE status='cancelled'").get()?.n).toBe(2)
  }
  const end = settleCancellation(db, worker, 5, 'epoch', true)
  if (stop) expect(end?.successor).toBeUndefined()
  else {
    expect(readTurnInput(db, end!.successor!.id).instruction).toBe(second.text)
    expect(readTaskContext(db, end!.successor!).steer).toBe(second.text)
  }
})

it('settles an earlier steer verification as blocked after a manual stop', async () => {
  using db = openDatabase(':memory:')
  const h = setup(db)
  h.admit('original work', { deterministic: true })
  const worker = h.claim('worker')
  const instruction = randomUUID()
  h.admit(instruction)
  const router = h.claim('router')
  const { tool } = createRouterTools(db, router, { maxSettledOrder: 0, source: readRouterIntentInput(db, router),
    signal: new AbortController().signal, opening: () => '', onMutation() {} })
  expect(await tool({ name: 'steer_worker', callId: randomUUID(),
    input: { expectedTurnId: worker.id, expectedGeneration: 1, instruction } })).toEqual({ status: 'pending_verification' })
  const job = beginRouterVerification(db, router, 400)!
  beginCancellation(db, h.sessionId, worker.id, 1, 401)
  const result = finishRouterVerification(db, router, 402, { lease: job.lease, fallback: false,
    decision: { outcome: 'control', control: { intent: 'steer', turnId: worker.id, generation: 1, instruction } } })
  expect(result?.result?.settlement).toBeDefined()
  expect(readRouterCheck(db, router)).toMatchObject({ state: 'done', verdict: 'blocked' })
  expect(settleCancellation(db, worker, 403, 'epoch', true)?.successor).toBeUndefined()
})

it('binds the ordered source and excerpt pairs in the append replay digest', () => {
  const mutation = { action: 'append_worker', callId: 'append', turnId: randomUUID(), generation: 1, instruction: 'a\n\nb' } as const
  const a = { sourceMessageId: randomUUID(), instruction: 'a' }
  const b = { sourceMessageId: randomUUID(), instruction: 'b' }
  const digest = mutationKey({ ...mutation, additions: [a, b] }).digest
  for (const additions of [[b, a], [a, { ...b, sourceMessageId: randomUUID() }], [a, { ...b, instruction: 'c' }]]) {
    expect(mutationKey({ ...mutation, additions }).digest).not.toBe(digest)
  }
  expect(mutationKey(mutation).digest).not.toBe(digest)
})

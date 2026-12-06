import { sessionConfigSchema } from '@hachimi/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { readTurnInput } from '../../../apps/server/src/db/primary-tasks.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 7000 }
const limited = { type: 'fault', mode: 'rate_limit' }
let fixture: Awaited<ReturnType<typeof workbenchFixture>>
beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })

async function config() {
  return sessionConfigSchema.parse(await (await fixture.api('primary/config')).json())
}

async function patch(value: object) {
  const response = await fixture.api('primary/config', 'PATCH', value)
  expect(response.status).toBe(200)
  return sessionConfigSchema.parse(await response.json())
}

const attempts = (db: ReturnType<typeof openDatabase>, id: string) =>
  db.prepare('SELECT * FROM model_arm_attempts WHERE turn_id = ? ORDER BY attempt_no').all(id)
const signals = (db: ReturnType<typeof openDatabase>, id: string) =>
  db.prepare('SELECT attempt_no, signal_kind, score_delta FROM model_arm_feedback WHERE turn_id = ? ORDER BY attempt_no, signal_kind').all(id)
async function waitFor(id: string, status: string) {
  await expect.poll(async () => (await fixture.tasks()).find((task) => task.id === id)?.executionStatus, poll).toBe(status)
}

it('keeps the queued policy, persisted pin and WS intact when two ACP sessions finish negotiation out of order', async () => {
  await fixture.start({
    steps: [chunk('result')],
    configGates: ['config-a', 'config-b'],
    variants: [{ startsWith: 'second', steps: [gate('prompt-b'), chunk('second answer')] }],
  }, { workerSlots: 2 })
  await fixture.api('workbench/capabilities')
  const socket = await fixture.socket(2)
  expect((await config()).routingMode).toBe('auto')

  const a = await fixture.send('first', 'first')
  const older = await fixture.workerFor(a.turn.id)
  await expect.poll(() => fixture.reached('config-a'), poll).toBe(true)
  const b = await fixture.send('second', 'second')
  const newer = await fixture.workerFor(b.turn.id)
  await expect.poll(() => fixture.reached('config-b'), poll).toBe(true)
  const c = await fixture.send('queued-auto', 'queued auto')
  const queued = await fixture.workerFor(c.turn.id)
  expect(queued.executionStatus).toBe('queued')
  const pinned = await patch({ model: 'gemini-4-neon', thoughtLevel: 'medium' })
  const d = await fixture.send('queued-pinned', 'queued pinned')
  const pinnedWorker = await fixture.workerFor(d.turn.id)
  expect(pinnedWorker.executionStatus).toBe('queued')

  using db = openDatabase(fixture.isolation.database)
  expect(readTurnInput(db, queued.id).routing).toMatchObject({ routingMode: 'auto', pinnedModel: null })
  expect(readTurnInput(db, pinnedWorker.id).routing).toMatchObject({
    routingMode: 'pinned', pinnedModel: 'gemini-4-neon', pinnedThoughtLevel: 'medium',
  })
  await fixture.release('config-b')
  await expect.poll(() => fixture.reached('prompt-b'), poll).toBe(true)
  expect(attempts(db, older.id)).toEqual([])
  expect(attempts(db, newer.id)).toMatchObject([{ routing_mode: 'auto' }])
  await fixture.release('config-a')
  await waitFor(older.id, 'completed')
  await fixture.release('prompt-b')
  await waitFor(pinnedWorker.id, 'completed')
  await waitFor(queued.id, 'completed')
  expect(attempts(db, queued.id)).toMatchObject([{ routing_mode: 'auto' }])
  expect(attempts(db, pinnedWorker.id)).toMatchObject([{ routing_mode: 'pinned', model_id: 'gemini-4-neon', thought_level: 'medium' }])
  const latest = await config()
  expect(latest).toMatchObject({ routingMode: 'pinned', model: pinned.model, thoughtLevel: pinned.thoughtLevel })
  const frames = socket.frames.filter((frame) => frame.type === 'config.updated')
  expect(frames.length).toBeGreaterThan(0)
  for (const frame of frames) {
    if (frame.type === 'config.updated') expect(frame.config).toMatchObject({ model: pinned.model, thoughtLevel: pinned.thoughtLevel, routingMode: 'pinned' })
  }
  expect(socket.invalid).toEqual([])
  const cached = db.prepare('SELECT model_id, thought_options FROM model_capabilities ORDER BY model_id').all()
  expect(cached).toContainEqual({ model_id: 'claude-sonnet-4-6', thought_options: null })
  const neon = cached.find(({ model_id }) => model_id === 'gemini-4-neon')
  expect(JSON.parse(String(neon?.thought_options)).options.map(({ value }: { value: string }) => value)).toEqual(['low', 'medium'])
  expect(db.prepare(`
    SELECT provider_config FROM turns WHERE id = ?
  `).get(pinnedWorker.id)?.provider_config).toEqual(expect.stringContaining('"routingMode":"pinned"'))
}, 20_000)

it('records only upstream 429, keeps a cooled pin fixed, and routes the next auto task around that exact arm', async () => {
  await fixture.start({
    steps: [chunk('result')],
    variants: [{ startsWith: 'limit', model: 'claude-sonnet-4-6', steps: [limited] }],
  }, { workerSlots: 1 })
  await fixture.api('workbench/capabilities')
  await patch({ model: 'claude-sonnet-4-6' })
  const root = await fixture.send('limited', 'limit')
  const old = await fixture.workerFor(root.turn.id)
  await waitFor(old.id, 'failed')
  expect((await fixture.workerFor(root.turn.id)).reason).toContain('锁定模型受到上游限流')
  using db = openDatabase(fixture.isolation.database)
  expect(attempts(db, old.id)).toMatchObject([{ model_id: 'claude-sonnet-4-6', thought_level: '', routing_mode: 'pinned' }])
  expect(signals(db, old.id)).toEqual([{ attempt_no: 1, signal_kind: 'rate_limited', score_delta: 0 }])
  expect(db.prepare('SELECT beta, consecutive_429, cooldown_until_ms FROM model_arm_stats').get())
    .toMatchObject({ beta: 1, consecutive_429: 1, cooldown_until_ms: expect.any(Number) })
  const cooled = await fixture.send('blocked', 'still pinned')
  const blocked = await fixture.workerFor(cooled.turn.id)
  await waitFor(blocked.id, 'failed')
  expect((await fixture.workerFor(cooled.turn.id)).reason).toContain('锁定模型正在限流冷却')
  expect(attempts(db, blocked.id)).toEqual([])
  expect(await fixture.prompts()).toHaveLength(1)
  await patch({ routingMode: 'auto' })
  const next = await fixture.send('bypass', 'lookup')
  const routed = await fixture.workerFor(next.turn.id)
  await waitFor(routed.id, 'completed')
  expect(attempts(db, routed.id)).toMatchObject([{ routing_mode: 'auto', model_id: expect.not.stringMatching(/^claude-sonnet-4-6$/u) }])
  await fixture.stop()
  await fixture.start()
  expect((await config()).routingMode).toBe('auto')
}, 20_000)

it.each(['no_receipt', 'succeeded', 'dispatched_unknown'])('retries a 429 only after quiescence and with no operation receipt (%s)', async (receipt) => {
  const updates = receipt === 'no_receipt' ? [] : [{
    type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'operation', kind: 'execute',
      status: receipt === 'succeeded' ? 'completed' : 'in_progress' },
  }]
  await fixture.start({ steps: [...updates, limited] }, { workerSlots: 1, localMode: true })
  const sent = await fixture.send('rate', 'lookup')
  const worker = await fixture.workerFor(sent.turn.id)
  await waitFor(worker.id, receipt === 'dispatched_unknown' ? 'interrupted_unknown' : 'failed')
  using db = openDatabase(fixture.isolation.database)
  const actual = attempts(db, worker.id)
  if (receipt === 'no_receipt') {
    expect(actual.map(({ attempt_no }) => attempt_no)).toEqual([1, 2])
    expect(new Set(actual.map(({ model_id, thought_level }) => JSON.stringify([model_id, thought_level]))).size).toBe(2)
    const prompts = await fixture.prompts()
    expect(new Set(prompts.map(({ cwd }) => cwd)).size).toBe(1)
    const scopes = db.prepare('SELECT home_scope, report_scope FROM session_bindings WHERE chain_id=(SELECT chain_id FROM task_chain_turns WHERE turn_id=?)').all(worker.id)
    expect(new Set(scopes.map(({ home_scope }) => home_scope)).size).toBe(2)
    expect(new Set(scopes.map(({ report_scope }) => report_scope)).size).toBe(2)
  } else {
    expect(actual).toHaveLength(1)
    expect(db.prepare('SELECT status FROM operation_receipts WHERE turn_id = ?').get(worker.id)).toEqual({ status: receipt })
  }
  expect(signals(db, worker.id).map(({ signal_kind }) => signal_kind)).toEqual(actual.map(() => 'rate_limited'))
  const ledger = db.prepare(`
    SELECT id,turn_generation,worker_attempt_no,outcome,expected_calls
    FROM usage_attempts WHERE turn_id=? AND origin='primary_worker' ORDER BY worker_attempt_no
  `).all(worker.id)
  expect(ledger).toEqual(actual.map(({ attempt_no }) => ({
    id: expect.any(String), turn_generation: worker.generation, worker_attempt_no: attempt_no, outcome: 'failed', expected_calls: null,
  })))
  expect(new Set(ledger.map(({ id }) => id)).size).toBe(actual.length)

}, 20_000)

it('scores explicit steers and deduplicates downloads across sealed URLs', async () => {
  await fixture.start({
    steps: [chunk('second result')],
    variants: [
      { startsWith: 'initial', steps: [gate('await-steer')] },
      { startsWith: 'report', steps: [{ type: 'report', name: 'sealed.md', content: 'sealed bytes' }] },
    ],
  }, { workerSlots: 1 })
  const first = await fixture.send('initial', 'initial')
  const before = await fixture.workerFor(first.turn.id)
  await expect.poll(() => fixture.reached('await-steer'), poll).toBe(true)
  expect((await fixture.api('primary/turns/' + before.id + '/steer', 'POST', {
    expectedGeneration: before.generation, instruction: 'new instruction',
  })).status).toBe(202)
  await waitFor(before.id, 'cancelled')
  await expect.poll(async () => (await fixture.tasks()).find((task) => task.parentTurnId === before.id)?.executionStatus, poll).toBe('completed')

  const report = await fixture.send('report', 'report')
  const made = await fixture.workerFor(report.turn.id)
  await waitFor(made.id, 'completed')
  const message = (await fixture.bootstrap()).tailMessages.find(({ turnId, kind }) => turnId === made.id && kind === 'worker_result')
  const attachment = message?.attachments[0]
  if (!message || !attachment) throw new Error('sealed report missing')
  expect((await fetch(fixture.url() + attachment.url)).status).toBe(401)
  using db = openDatabase(fixture.isolation.database)
  expect(await (await fixture.api('attachments/' + attachment.id + '?preview=1')).text()).toBe('sealed bytes')
  expect(signals(db, made.id).map(({ signal_kind }) => signal_kind)).toEqual(['completed'])
  for (const path of ['attachments/' + attachment.id, 'reports/sealed-' + attachment.id, 'workspace/files/sealed-' + attachment.id]) {
    expect(await (await fixture.api(path)).text()).toBe('sealed bytes')
  }
  expect(signals(db, before.id)).toEqual([{ attempt_no: 1, signal_kind: 'corrected', score_delta: -1.5 }])
  await expect.poll(() => signals(db, made.id).map(({ signal_kind }) => signal_kind), poll).toEqual(['completed', 'downloaded'])
  const reply = { localId: 'reply', text: '这个结果有误，请重新生成报告', replyToMessageId: message.id }
  expect((await fixture.api('primary/messages', 'POST', reply)).status).toBe(200)
  expect((await fixture.api('primary/messages', 'POST', reply)).status).toBe(200)
  expect(signals(db, made.id)).toEqual([
    { attempt_no: 1, signal_kind: 'completed', score_delta: 1 },
    { attempt_no: 1, signal_kind: 'downloaded', score_delta: 1 },
  ])
}, 20_000)

it('freezes the root policy before Router dispatch and validates a model that cannot use the desktop', async () => {
  await fixture.start({
    steps: [],
    variants: [
      { channel: 'router', steps: [gate('before-dispatch'), {
        type: 'coord_call', name: 'dispatch_worker', callId: 'dispatch',
        input: { dispatchKey: 'work', title: 'Background', instruction: 'research', complexityScore: 0.83 },
      }] },
      { channel: 'worker', steps: [chunk('result')] },
    ],
  }, { routerEnabled: true, workerSlots: 1, vncPort: 5901 })
  await fixture.api('workbench/capabilities')
  await patch({ model: 'gemini-4-carbon', thoughtLevel: 'medium' })
  const root = await fixture.send('dispatch', 'lookup')
  await expect.poll(() => fixture.reached('before-dispatch'), poll).toBe(true)
  await patch({ routingMode: 'auto' })
  await fixture.release('before-dispatch')
  await expect.poll(async () => (await fixture.tasks()).some(({ parentTurnId }) => parentTurnId === root.turn.id), poll).toBe(true)
  const worker = await fixture.workerFor(root.turn.id)
  await waitFor(worker.id, 'completed')
  using db = openDatabase(fixture.isolation.database)
  expect(readTurnInput(db, worker.id).routing).toMatchObject({
    complexityScore: 0.83, routingMode: 'pinned',
  })
  expect(attempts(db, worker.id)).toMatchObject([{
    model_id: 'gemini-4-carbon', thought_level: 'medium', routing_mode: 'pinned',
  }])
  await patch({ model: 'gemini-4-carbon' })
  const desktop = await fixture.send('desktop', '/desktop open a page')
  const denied = await fixture.workerFor(desktop.turn.id)
  await waitFor(denied.id, 'failed')
  expect(attempts(db, denied.id)).toEqual([])
  expect((await fixture.workerFor(desktop.turn.id)).reason).toBe('锁定模型不可用于当前任务')
}, 20_000)

it('syncs retired models under the same providerVersion, hides orchestrators, restricts auto to Gemini, and allows manual Opus pin', async () => {
  await fixture.start({
    version: '1.5.25',
    modelMenu: ['gemini-4-argon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-argon', 'claude-opus-5-5'],
    steps: [chunk('ok')],
  }, { workerSlots: 1 })
  await fixture.api('workbench/capabilities')
  expect((await config()).modelConfig?.options.map(({ value }) => value)).toEqual([
    'gemini-4-argon', 'gemini-4-neon', 'gemini-4-hydrogen', 'claude-opus-5-5',
  ])
  expect((await fixture.api('primary/config', 'PATCH', { model: 'gemini-pro-orchestrator-argon' })).status).toBe(409)

  // First auto turn caches capabilities and selects a Gemini model.
  const first = await fixture.send('sync-1', 'first')
  const firstWorker = await fixture.workerFor(first.turn.id)
  await waitFor(firstWorker.id, 'completed')
  using db = openDatabase(fixture.isolation.database)
  expect(attempts(db, firstWorker.id)[0]?.model_id).toMatch(/^gemini-4-(?:argon|neon|hydrogen)$/u)

  // Backend retires gemini-4-argon while providerVersion stays 1.5.25; next turn refreshes menu & prunes model_capabilities.
  await fixture.stop()
  await fixture.start({
    version: '1.5.25',
    modelMenu: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-argon', 'claude-opus-5-5'],
    steps: [chunk('ok')],
  }, { workerSlots: 1 })
  await expect.poll(async () => (await config()).modelConfig?.options.map(({ value }) => value), poll).toEqual([
    'gemini-4-neon', 'gemini-4-hydrogen', 'claude-opus-5-5',
  ])
  expect((await fixture.api('primary/config', 'PATCH', { model: 'gemini-4-argon' })).status).toBe(409)
  expect(db.prepare('SELECT model_id FROM model_capabilities WHERE provider_version = ? ORDER BY model_id').all('1.5.25')
    .map(({ model_id }) => model_id)).not.toContain('gemini-4-argon')

  // User can still manually pin claude-opus-5-5 and run a turn on it.
  await patch({ model: 'claude-opus-5-5', thoughtLevel: 'high' })
  const manual = await fixture.send('sync-2', 'manual opus')
  const manualWorker = await fixture.workerFor(manual.turn.id)
  await waitFor(manualWorker.id, 'completed')
  expect(attempts(db, manualWorker.id)).toMatchObject([{
    model_id: 'claude-opus-5-5', thought_level: 'high', routing_mode: 'pinned',
  }])
}, 25_000)

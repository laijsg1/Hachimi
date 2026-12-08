import { randomInt, randomUUID } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
// eslint-disable-next-line hachimi/no-fixed-wait -- observe a quiet window after worker completion to verify zero unsolicited Router prompts
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { zeroToolPrompt } from '../../../apps/server/src/acp/scoped-router.ts'
import { seedGeneration } from '../../../apps/server/tests/support/usage-generation.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'
import { remember } from './support/memory-scenarios.ts'

const poll = { timeout: 8000, interval: 25 }
type Frame = {
  direction: string; pid: number; method?: string
  params?: {
    cwd?: string; sessionId?: string; mcpServers?: { name: string }[]
    _meta?: { antigravity?: { systemPrompt?: { append?: string } } }
    prompt?: { text: string; _meta?: Record<string, unknown> }[]
  }
}
async function transcript(path: string): Promise<Frame[]> {
  const log = await readFile(path, 'utf8')
  return log.trim().split('\n').map((line) => {
    const { line: wire, ...source } = JSON.parse(line)
    return { ...source, ...JSON.parse(wire) }
  })
}
const dispatch = { type: 'coord_call', name: 'dispatch_worker', callId: 'cache-worker',
  input: { dispatchKey: 'cache-worker', title: 'Wait for the sealed result', instruction: 'Hold for release', complexityScore: 0.2 } }
const coordSetups = (frames: Frame[]) => frames.filter(({ direction, method, params }) =>
  direction === 'in' && (method === 'session/new' || method === 'session/resume') && params?.mcpServers?.[0]?.name === 'hachimi_coord')
const coordPrompts = (frames: Frame[]) => frames.filter(({ direction, method, params }) =>
  direction === 'in' && method === 'session/prompt' && params?.prompt?.some(({ _meta }) => _meta?.['hachimi/context'] === 'router'))

it('delivers ten distinct coord turns in a single resident process (1 new + 0 resumes) and reconciles every new physical usage row', async () => {
  const fixture = await workbenchFixture()
  try {
    const wire = join(fixture.isolation.root, 'router.jsonl')
    const messages = Array.from({ length: 10 }, (_, i) => 'coord-' + i + '-' + randomUUID())
    const effects = messages.map((_, i) => 'router-call-' + i)
    const reply = (i: number) => 'Router response ' + i
    const done = 'Worker result ' + randomUUID()
    await fixture.start({ usage: true, steps: [chunk('Thread ready')], variants: [
      ...messages.map((text, i) => ({
        channel: 'router', startsWith: text, steps: [gate(effects[i]!),
          ...(i === 0 ? [{ type: 'coord_call', name: 'list_workers', callId: 'read-before-dispatch', input: {} }, dispatch]
            : i === 1 ? [{ type: 'recall_user_message' }] : [chunk(reply(i))])],
      })),
      { channel: 'worker', startsWith: messages[0], steps: [gate('worker-held'), chunk(done)] },
      { channel: 'thread_title', steps: [chunk('{"title":"Independent title"}')] },
    ] }, { routerEnabled: true, fakeWireLog: wire, workerSlots: 2 })
    using db = openDatabase(fixture.isolation.database)
    const ids: string[] = []
    const rowids = messages.map((_, i) => 1 + i + firstRow)
    function deliveries() {
      return db.prepare(`
        SELECT d.turn_id,d.state,b.home_scope,b.agy_session_id FROM session_deliveries d
        JOIN session_bindings b USING(home_scope) WHERE b.router_id IS NOT NULL ORDER BY d.rowid
      `).all()
    }

    for (const [i, text] of messages.entries()) {
      const sent = await fixture.send(randomUUID(), text)
      ids.push(sent.turn.id)
      await expect.poll(() => fixture.reached(effects[i]!), { ...poll, message: 'coord round ' + i }).toBe(true)
      expect(deliveries().at(-1)).toMatchObject({ turn_id: sent.turn.id, state: 'sending' })
      const active = deliveries().at(-1)!
      const home = join(fixture.isolation.root, 'session-cache/router/run', String(active.home_scope), 'home')
      {
        using journal = seedGeneration(home, String(active.agy_session_id))
        journal.add(rowids[i]!, 'gemini-4-neon', i ? 8 : 10, i ? 2 : 0, 2, 'test-ledger')
      }
      if (i === 1) {
        const worker = await fixture.workerFor(ids[0]!)
        expect(worker.executionStatus).toBe('running')
        expect(db.prepare('SELECT count(*) AS total FROM archived_exchanges WHERE user_message_id=(SELECT user_message_id FROM turns WHERE id=?)')
          .get(ids[0]!)?.total).toBe(0)
      }
      await fixture.release(effects[i]!)
      await expect.poll(() => deliveries().at(-1)?.state, poll).toBe('committed')
      if (i === 0) await expect.poll(() => fixture.reached('worker-held'), poll).toBe(true)
      if (i === 1) {
        expect((await fixture.bootstrap()).tailMessages.at(-1)?.text).toBe(messages[0])
        const count = coordPrompts(await transcript(wire)).length
        await fixture.release('worker-held')
        await expect.poll(async () => (await fixture.bootstrap()).tailMessages.at(-1)?.text, poll).toBe(done)
        await delay(1100)
        expect(coordPrompts(await transcript(wire))).toHaveLength(count)
      }
      if (i === 3 || i === 6) {
        const response = await fixture.api('task-threads', 'POST', { localId: randomUUID(), text: 'Name this isolated task ' + randomUUID() })
        expect(response.status).toBe(200)
        const { taskThread } = await response.json() as { taskThread: { sessionId: string } }
        await expect.poll(() => db.prepare("SELECT count(*) AS total FROM usage_attempts WHERE origin='thread_title' AND outcome='completed'")
          .get()?.total, poll).toBe(i === 3 ? 1 : 2)
        await expect.poll(() => db.prepare("SELECT status FROM task_thread_supervisor_jobs WHERE thread_session_id = ?").get(taskThread.sessionId)?.status,
          poll).toBe('notified_user')
      }
    }

    const frames = await transcript(wire)
    const setups = coordSetups(frames)
    const prompts = coordPrompts(frames)
    const foregroundPrompts = prompts.filter(({ params }) => params?.prompt?.some(({ _meta }) => _meta?.['hachimi/context'] === 'origin'))
    expect(setups.map(({ method }) => method)).toEqual(['session/new'])
    expect(foregroundPrompts).toHaveLength(10)
    expect(prompts.length).toBeGreaterThanOrEqual(12)
    expect(new Set(prompts.map(({ pid }) => pid)).size).toBe(1)
    expect(new Set(prompts.map(({ params }) => params?.sessionId)).size).toBe(1)
    expect(foregroundPrompts[1]?.params?.prompt).not.toEqual(expect.arrayContaining([expect.objectContaining({ text: messages[0] })]))
    const workerUpdates = foregroundPrompts.flatMap(({ params }) => params?.prompt ?? []).filter(({ _meta }) => _meta?.['hachimi/context'] === 'worker-settled')
    expect(workerUpdates.filter(({ text }) => text.includes(done))).toHaveLength(1)
    const micro = frames.filter(({ direction, method, params }) => direction === 'in' && method === 'session/new'
      && params?._meta?.antigravity?.systemPrompt?.append === zeroToolPrompt)
    expect(micro.length).toBeGreaterThanOrEqual(2)
    expect(micro.every(({ params, pid }) => params?.mcpServers?.length === 0 && !prompts.some((frame) => frame.pid === pid))).toBe(true)
    const attempts = db.prepare("SELECT id,turn_id,acp_session_id,process_id FROM usage_attempts WHERE role='router' AND origin='router_coord' ORDER BY rowid").all()
    expect(attempts.filter(({ turn_id }) => ids.includes(String(turn_id))).map(({ turn_id }) => turn_id)).toEqual(ids)
    expect(new Set(attempts.map(({ process_id }) => process_id)).size).toBe(1)
    expect(new Set(attempts.map(({ acp_session_id }) => acp_session_id)).size).toBe(1)
    const calls = db.prepare(`
      SELECT c.home_scope,c.gen_rowid,c.input_total,c.cache_read,c.output_tokens FROM usage_calls c
      JOIN usage_attempts a ON a.id=c.attempt_id WHERE a.role='router' ORDER BY a.rowid
    `).all()
    expect(calls).toEqual(rowids.map((gen_rowid, i) => ({
      home_scope: deliveries()[0]?.home_scope, gen_rowid, input_total: 10, cache_read: i ? 2 : 0, output_tokens: 2,
    })))
    const microUsage = db.prepare("SELECT acp_session_id FROM usage_attempts WHERE role='micro' AND origin='thread_title' AND outcome='completed' ORDER BY rowid").all()
    expect(microUsage).toHaveLength(2)
    expect(new Set(microUsage.map(({ acp_session_id }) => acp_session_id)).size).toBe(2)
    expect(microUsage.every(({ acp_session_id }) => acp_session_id !== attempts[0]?.acp_session_id)).toBe(true)
  } finally { await fixture.close() }
}, 60_000)

const firstRow = randomInt(1000, 10000)

it('compacts on idle and resumes the same session regardless of age or tokens, then rotates cold on missing storage or privacy invalidation', async () => {
  const fixture = await workbenchFixture()
  try {
    const wire = join(fixture.isolation.root, 'rotate.jsonl')
    const fact = '平时我喜欢乌龙茶。'
    const held = 'Long worker request ' + randomUUID()
    await fixture.start({ usage: true, steps: [chunk('Router returned')], variants: [
      ...remember(fact, 'preference', 'tea', '用户喜欢乌龙茶。'),
      { channel: 'router', startsWith: held, steps: [dispatch] },
      { channel: 'worker', startsWith: held, steps: [gate('hold-for-cold-seed'), chunk('Finished')] },
    ] }, { routerEnabled: true, fakeWireLog: wire, routerCacheIdleMs: 1500, routerCompactThresholdTokens: 5 })
    using db = openDatabase(fixture.isolation.database)
    async function send(text: string) {
      const round = await fixture.send(randomUUID(), text)
      await expect.poll(() => db.prepare('SELECT state FROM session_deliveries WHERE turn_id=? ORDER BY attempt_no DESC LIMIT 1')
        .get(round.turn.id)?.state, poll).toBe('committed')
    }
    const ready = () => db.prepare("SELECT home_scope,agy_session_id,last_model_call_ms,estimated_context_tokens FROM session_bindings WHERE router_id IS NOT NULL AND status='ready'").get()
    const compactCount = () => db.prepare("SELECT count(*) AS count FROM usage_attempts WHERE role='router' AND origin='router_compact' AND outcome='completed'").get()?.count
    const runHomeMissing = (homeScope: string) => stat(join(fixture.isolation.root, 'session-cache/router/run', homeScope, 'home')).then(() => false, () => true)

    await send(fact)
    await send(held)
    await expect.poll(() => fixture.reached('hold-for-cold-seed'), poll).toBe(true)
    const first = ready()!
    expect(first).toBeDefined()

    // Idle timeout compacts the resident session and seals it for subsequent resume.
    await expect.poll(compactCount, poll).toBe(1)
    await expect.poll(() => runHomeMissing(String(first.home_scope)), poll).toBe(true)
    expect(ready()?.estimated_context_tokens).toBe(5)
    const memoryRow = async () => db.prepare("SELECT id FROM memory_items WHERE fact_key='tea' AND status='active'").get() as { id: string } | undefined
    await expect.poll(memoryRow, poll).toMatchObject({ id: expect.any(String) })
    const teaId = (await memoryRow())!.id

    // R7: old last_model_call_ms and >100k estimated_context_tokens do NOT trigger cold rotation; session/resume restores same agy_session_id.
    db.prepare('UPDATE session_bindings SET last_model_call_ms=?, estimated_context_tokens=150000 WHERE home_scope=?')
      .run(Date.now() - 60 * 60_000 - 1, String(first.home_scope))
    await send('Resume after idle compact despite age and token count')
    const second = ready()!
    expect(second.agy_session_id).toBe(first.agy_session_id)

    // Wait for second idle compact + seal, then remove stored session file -> cold fallback seeds prior active work.
    await expect.poll(compactCount, poll).toBe(2)
    await expect.poll(() => runHomeMissing(String(second.home_scope)), poll).toBe(true)
    const inventory = join(fixture.isolation.root, 'session-cache/router/store', String(second.home_scope))
    await stat(inventory)
    await rm(join(inventory, String(second.agy_session_id) + '.json'))
    await send('Cold fallback after missing storage')
    const third = ready()!
    expect(third.agy_session_id).not.toBe(second.agy_session_id)
    const framesBeforeForget = await transcript(wire)
    expect(coordPrompts(framesBeforeForget).at(-1)?.params?.prompt).toContainEqual(expect.objectContaining({
      text: expect.stringContaining(held), _meta: { 'hachimi/context': 'background-origin' },
    }))

    // Privacy invalidation (forgetting a memory item) invalidates the ready binding and rotates cold on next turn.
    expect((await fixture.api('memory/items/' + teaId, 'DELETE')).status).toBe(200)
    expect(ready()).toBeUndefined()
    await send('Cold fallback after privacy invalidation')
    const fourth = ready()!
    expect(fourth.agy_session_id).not.toBe(third.agy_session_id)

    const frames = await transcript(wire)
    expect(coordSetups(frames).map(({ method }) => method)).toEqual(['session/new', 'session/resume', 'session/new', 'session/new'])
    const compactPrompts = frames.filter(({ direction, method, params }) => direction === 'in' && method === 'session/prompt'
      && params?.prompt?.some(({ text }) => text.startsWith('/compact ')))
    expect(compactPrompts.length).toBeGreaterThanOrEqual(2)
    await fixture.release('hold-for-cold-seed')
  } finally { await fixture.close() }
}, 30_000)

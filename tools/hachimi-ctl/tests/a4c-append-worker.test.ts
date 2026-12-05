import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { verifyRouterGate } from '../src/smoke-router-policy.ts'
import { serveTls } from '../../../apps/server/tests/support/tls.ts'
import { answerApns, localApns } from './support/apns.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 8000, interval: 25 }
const recall = { type: 'recall_user_message' }
type Frame = { direction: string; pid: number; method?: string; params?: { cwd?: string; sessionId?: string; prompt?: { text: string; _meta?: Record<string, unknown> }[] } }
type Captured = { task: string; server: { url: string; headers: { name: string; value: string }[] } }

async function wire(path: string): Promise<Frame[]> {
  return (await readFile(path, 'utf8')).trim().split('\n').map((line) => {
    const record: { direction: string; pid: number; line: string } = JSON.parse(line)
    return { ...record, ...JSON.parse(record.line) }
  })
}

let fixture: Awaited<ReturnType<typeof workbenchFixture>>
beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })

it('smoke-router-policy allows append_worker alongside the existing Router tools', async () => {
  expect(await verifyRouterGate(fixture.isolation.root, false, AbortSignal.timeout(15_000))).toBe(true)
})

it('A4c: continues a settled main-line Worker chain via session/resume and falls back cold with capsule after idle timeout', async () => {
  const firstPrompt = 'a4c-first-' + randomUUID()
  const secondPrompt = 'a4c-second-' + randomUUID()
  const thirdPrompt = 'a4c-third-' + randomUUID()
  const wireLog = join(fixture.isolation.root, 'a4c.wire')
  const scenarioPath = join(fixture.isolation.root, 'scenario.json')
  const baseVariants = [
    { channel: 'router', startsWith: firstPrompt, steps: [
      { type: 'coord_call', name: 'dispatch_worker', callId: 'd1', input: { dispatchKey: 'd1', title: 'First task', instruction: 'Handle first request' } },
    ] },
    { channel: 'worker', startsWith: firstPrompt, steps: [chunk('First answer'), { type: 'report', name: 'r1.md', content: firstPrompt }] },
    { channel: 'worker', startsWith: secondPrompt, steps: [recall, { type: 'report', name: 'r2.md', content: secondPrompt }] },
    { channel: 'worker', startsWith: thirdPrompt, steps: [chunk('Cold recovered'), { type: 'report', name: 'r3.md', content: thirdPrompt }] },
  ]
  await fixture.start({ usage: true, steps: [], variants: baseVariants }, { routerEnabled: true, fakeWireLog: wireLog })
  const turn1 = await fixture.send('a4c-1', firstPrompt)
  const w1 = await fixture.workerFor(turn1.turn.id)
  await expect.poll(async () => (await fixture.tasks()).find(({ id }) => id === w1.id)?.executionStatus, poll).toBe('completed')
  const w1Message = (await fixture.bootstrap()).tailMessages.find((m) => m.turnId === w1.id && m.role === 'assistant')!

  using db = openDatabase(fixture.isolation.database)
  const chainRow = db.prepare('SELECT chain_id FROM task_chain_turns WHERE turn_id = ?').get(w1.id) as { chain_id: string }
  const b1 = db.prepare('SELECT home_scope, agy_session_id, report_scope FROM session_bindings WHERE chain_id = ? AND status = \'ready\'').get(chainRow.chain_id)!
  expect(b1.report_scope).toBe(w1.id)

  // Update scenario.json with the settled chainId for Turn 2 & Turn 3 Router dispatches.
  await writeFile(scenarioPath, JSON.stringify({
    usage: true, steps: [],
    variants: [
      { channel: 'router', startsWith: secondPrompt, steps: [
        { type: 'coord_call', name: 'dispatch_worker', callId: 'd2', input: {
          dispatchKey: 'd2', title: 'Continue chain', instruction: 'Continue analyzing with new data', chainId: chainRow.chain_id,
        } },
      ] },
      { channel: 'router', startsWith: thirdPrompt, steps: [
        { type: 'coord_call', name: 'dispatch_worker', callId: 'd3', input: {
          dispatchKey: 'd3', title: 'Cold fallback', instruction: 'Continue after timeout', chainId: chainRow.chain_id,
        } },
      ] },
      ...baseVariants,
    ],
  }))

  // Turn 2: reply quoting w1Message -> hits 60m/200K cache -> session/resume + new reportScope, zero new session/new.
  const turn2 = await fixture.send('a4c-2', secondPrompt, undefined, w1Message.id)
  const w2 = await fixture.workerFor(turn2.turn.id)
  await expect.poll(async () => (await fixture.tasks()).find(({ id }) => id === w2.id)?.executionStatus, poll).toBe('completed')
  const b2 = db.prepare('SELECT home_scope, agy_session_id, report_scope FROM session_bindings WHERE chain_id = ? AND status = \'ready\'').get(chainRow.chain_id)!
  expect(b2.agy_session_id).toBe(b1.agy_session_id)
  expect(b2.report_scope).toBe(w2.id)
  expect(b2.report_scope).not.toBe(b1.report_scope)
  const w2Message = (await fixture.bootstrap()).tailMessages.find((m) => m.turnId === w2.id && m.role === 'assistant')!
  expect(w2Message.text).toContain(firstPrompt)

  // Verify session/new count for Worker stayed at 1 and session/resume ran once before Turn 3.
  const framesAfter2 = (await wire(wireLog)).filter((f) => f.direction === 'in' && f.params?.sessionId === b1.agy_session_id || (f.direction === 'in' && f.method === 'session/new' && String(f.params?.cwd).includes(chainRow.chain_id)))
  expect(framesAfter2.filter((f) => f.method === 'session/new')).toHaveLength(1)
  expect(framesAfter2.filter((f) => f.method === 'session/resume')).toHaveLength(1)

  // Turn 3: expire idle timeout -> cold start with worker-handoff capsule.
  db.prepare('UPDATE session_bindings SET last_model_call_ms = ? WHERE home_scope = ?').run(Date.now() - 61 * 60_000, String(b2.home_scope))
  const turn3 = await fixture.send('a4c-3', thirdPrompt)
  const w3 = await fixture.workerFor(turn3.turn.id)
  await expect.poll(async () => (await fixture.tasks()).find(({ id }) => id === w3.id)?.executionStatus, poll).toBe('completed')
  const b3 = db.prepare('SELECT agy_session_id FROM session_bindings WHERE chain_id = ? AND status = \'ready\'').get(chainRow.chain_id)!
  expect(b3.agy_session_id).not.toBe(b1.agy_session_id)
  const coldPrompt = (await wire(wireLog)).filter((f) => f.direction === 'in' && f.method === 'session/prompt' && f.params?.sessionId === b3.agy_session_id).at(-1)
  expect(JSON.stringify(coldPrompt?.params?.prompt)).toContain('worker-handoff')
}, 25_000)

it('E: verifies append_worker, cancels cold gen 1 cleanly, starts gen 2 on same chain, and invalidates gen 1 bearer (401)', async () => {
  const apns = await localApns((_req, res) => answerApns(res, 200))
  const upstream = await serveTls((_req, res) => {
    res.end(JSON.stringify({ result: { content: [{ type: 'text', text: 'upstream-ok' }] } }))
  })
  const bFixture = await workbenchFixture(apns.url)
  try {
    const keyPath = join(bFixture.isolation.root, 'vault.keys.json')
    const capture = join(bFixture.isolation.root, 'grant')
    const configPath = join(bFixture.isolation.root, 'broker-config.json')
    const wireLog = join(bFixture.isolation.root, 'append.wire')
    await writeFile(keyPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o640 })
    await writeFile(configPath, JSON.stringify({
      keys: keyPath, token: 'tok', capture, endpoint: upstream.url, opsToken: 'ops', provision: true,
    }), { mode: 0o600 })

    const workPrompt = 'append-base-' + randomUUID()
    const appendExcerpt = '顺便核对备用方案'
    const appendMsg = '请继续这个任务，' + appendExcerpt
    await bFixture.start({
      usage: true, steps: [],
      variants: [
        { channel: 'router', startsWith: workPrompt, steps: [
          { type: 'coord_call', name: 'dispatch_worker', callId: 'dw', input: { dispatchKey: 'dw', title: 'Base work', instruction: workPrompt } },
        ] },
        { channel: 'worker', startsWith: workPrompt, steps: [gate('hold-gen1'), chunk('gen1 dropped')] },
        { channel: 'router', startsWith: appendMsg, steps: [{ type: 'control_proposal', action: 'append_worker', instruction: appendExcerpt }] },
        { channel: 'intent', startsWith: appendMsg, steps: [{ type: 'intent_reply', intent: 'append', instruction: appendExcerpt }] },
        { channel: 'worker', startsWith: appendExcerpt, steps: [gate('hold-gen2'), recall, chunk('gen2 finished')] },
      ],
    }, {
      serverEntry: new URL('./support/broker-gateway.ts', import.meta.url), serverArgs: [configPath],
      routerEnabled: true, fakeWireLog: wireLog,
    })

    const initial = await bFixture.send('e-1', workPrompt)
    const gen1 = await bFixture.workerFor(initial.turn.id)
    await expect.poll(() => bFixture.reached('hold-gen1'), poll).toBe(true)
    const grant1 = JSON.parse(await readFile(capture, 'utf8')) as Captured
    expect(grant1.task).toBe(gen1.id)
    const call1 = await fetch(grant1.server.url, {
      method: 'POST',
      headers: { ...Object.fromEntries(grant1.server.headers.map((h) => [h.name, h.value])), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'g1', method: 'tools/call', params: { name: 'read' } }),
    })
    expect(call1.status).toBe(200)

    // Send natural-language append message -> Router proposes append_worker -> Hydrogen confirms -> gen 1 cancelled.
    const appendTurn = await bFixture.send('e-2', appendMsg)
    await expect.poll(async () => (await bFixture.tasks()).find((t) => t.id === appendTurn.turn.id)?.executionStatus, poll).toBe('completed')
    expect((await bFixture.bootstrap()).tailMessages.find((m) => m.turnId === appendTurn.turn.id && m.role === 'assistant')?.text)
      .toBe('已提交追加信息请求。')

    await bFixture.release('hold-gen1')
    await expect.poll(() => bFixture.reached('hold-gen2'), poll).toBe(true)

    // Gen 1 bearer MUST now return 401; Gen 2 has a new bearer and runs with generation=2 on the same chain.
    const staleCall = await fetch(grant1.server.url, {
      method: 'POST',
      headers: { ...Object.fromEntries(grant1.server.headers.map((h) => [h.name, h.value])), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'g1-stale', method: 'tools/call', params: { name: 'read' } }),
    })
    expect(staleCall.status).toBe(401)

    const grant2 = JSON.parse(await readFile(capture, 'utf8')) as Captured
    expect(grant2.task).not.toBe(gen1.id)
    expect(grant2.server.headers[0]?.value).not.toBe(grant1.server.headers[0]?.value)
    const call2 = await fetch(grant2.server.url, {
      method: 'POST',
      headers: { ...Object.fromEntries(grant2.server.headers.map((h) => [h.name, h.value])), 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'g2', method: 'tools/call', params: { name: 'read' } }),
    })
    expect(call2.status).toBe(200)

    await bFixture.release('hold-gen2')
    await expect.poll(async () => (await bFixture.tasks()).find((t) => t.id === grant2.task)?.executionStatus, poll).toBe('completed')

    using db = openDatabase(bFixture.isolation.database)
    const c1 = db.prepare('SELECT chain_id FROM task_chain_turns WHERE turn_id = ?').get(gen1.id) as { chain_id: string }
    const c2 = db.prepare('SELECT chain_id FROM task_chain_turns WHERE turn_id = ?').get(grant2.task) as { chain_id: string }
    expect(c2.chain_id).toBe(c1.chain_id)
    expect(db.prepare('SELECT generation FROM turns WHERE id = ?').get(grant2.task)).toEqual({ generation: 2 })
    const binding = db.prepare('SELECT agy_session_id FROM session_bindings WHERE chain_id = ? AND status = \'ready\'').get(c1.chain_id) as { agy_session_id: string }
    const frames = (await wire(wireLog)).filter((f) => f.direction === 'in' && f.params?.sessionId === binding.agy_session_id)
    expect(frames.filter((f) => f.method === 'session/resume')).toHaveLength(0)
    expect(db.prepare("SELECT json_extract(d.target_json, '$.setupPath') AS path, b.status FROM session_deliveries d JOIN session_bindings b ON b.home_scope=d.home_scope WHERE d.turn_id=?").get(grant2.task))
      .toEqual({ path: 'new', status: 'ready' })
    const gen2Prompt = frames.filter((f) => f.method === 'session/prompt').at(-1)?.params?.prompt
    expect(gen2Prompt?.some((b) => b._meta?.['hachimi/context'] === 'append' && b.text === appendExcerpt)).toBe(true)
  } finally {
    await bFixture.close()
    await upstream.close()
    await apns.close()
  }
}, 25_000)

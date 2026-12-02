import { randomInt, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { seedGeneration } from '../../../apps/server/tests/support/usage-generation.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'
import { threadApi } from './support/task-threads.ts'

const poll = { timeout: 8000, interval: 25 }
const recall = { type: 'recall_user_message' }
type Fixture = Awaited<ReturnType<typeof workbenchFixture>>

async function wire(path: string) {
  return (await readFile(path, 'utf8')).trim().split('\n').map((line) => {
    const record: { pid: number; line: string } = JSON.parse(line)
    const frame: { method?: string; params?: { sessionId?: string; cwd?: string; prompt?: unknown[] } } = JSON.parse(record.line)
    return { ...frame, pid: record.pid }
  })
}

async function completed(fixture: Fixture, id: string, answer: string) {
  await expect.poll(async () => (await threadApi(fixture).bootstrap(id)).tailMessages.some(({ role, text }) =>
    role === 'assistant' && text.includes(answer)), poll).toBe(true)
}

it.each([false, true])('continues a real thread across PID replacement, damaged inventory=%s', async (damaged) => {
  const fixture = await workbenchFixture()
  try {
    const receipt = 'receipt-' + randomUUID()
    const followup = 'followup-' + randomUUID()
    const wireLog = join(fixture.isolation.root, 'worker.wire')
    await fixture.start({ usage: true, resumeOffersNeon: true, steps: [], variants: [
      { startsWith: receipt, steps: [chunk('First completed'), { type: 'report', name: 'note.md', content: receipt }] },
      { startsWith: followup, steps: [damaged ? chunk('Recovered with capsule') : recall, { type: 'report', name: 'note.md', content: followup }] },
    ] }, { fakeWireLog: wireLog })
    const threads = threadApi(fixture)
    await fixture.api('primary/config', 'PATCH', { routingMode: 'pinned', model: 'gemini-4-hydrogen', thoughtLevel: 'medium' })
    const first = await threads.create({ localId: randomUUID(), title: 'Continuity', text: receipt })
    const thread = first.taskThread.sessionId
    await completed(fixture, thread, 'First completed')
    using db = openDatabase(fixture.isolation.database)
    const binding = db.prepare('SELECT * FROM session_bindings WHERE owner_turn_id IS NULL AND status=\'ready\'').get()!
    expect(binding).toMatchObject({ status: 'ready', report_scope: first.turn?.id })
    const [before] = (await fixture.prompts()).filter(({ sessionId }) => sessionId === binding.agy_session_id)
    const store = join(fixture.isolation.root, 'session-cache', 'worker', 'store', String(binding.home_scope))
    if (damaged) await writeFile(join(store, String(binding.agy_session_id) + '.json'), '{}', { mode: 0o600 })
    const next = await threads.send(thread, randomUUID(), followup)
    await completed(fixture, thread, damaged ? 'Recovered with capsule' : receipt)
    const attempts = db.prepare("SELECT * FROM usage_attempts WHERE role='worker' ORDER BY started_at_ms").all()
    expect(attempts).toHaveLength(2)
    const id = String(attempts[1]!.acp_session_id)
    expect(id === binding.agy_session_id).toBe(!damaged)
    expect(attempts[1]?.process_id).not.toBe(attempts[0]?.process_id)
    const frames = (await wire(wireLog)).filter((frame) => frame.params?.cwd === before?.cwd || frame.params?.sessionId === id)
    expect(frames.filter(({ method }) => method === 'session/new')).toHaveLength(damaged ? 2 : 1)
    const sent = JSON.stringify(frames.findLast(({ method }) => method === 'session/prompt')?.params?.prompt)
    expect(sent).toContain(followup)
    if (damaged) expect(sent).toContain('worker-handoff')
    else {
      expect(frames.filter(({ method }) => method === 'session/resume')).toHaveLength(1)
      expect(sent).not.toContain(receipt)
      expect(sent).not.toContain('"history"')
      expect(sent).not.toContain('"reports"')
      expect(frames.some(({ method }) => method === 'session/set_config_option')).toBe(true)
    }
    const deliveries = db.prepare('SELECT turn_id,state,attempt_no FROM session_deliveries ORDER BY rowid').all()
    expect(deliveries).toEqual([first.turn, next.turn].map((turn) => ({ turn_id: turn?.id, state: 'committed', attempt_no: 1 })))
  } finally {
    await fixture.close()
  }
}, 18000)

it('attributes only the appended generation rows to the recovered prompt on the next process', async () => {
  const fixture = await workbenchFixture()
  try {
    const anchor = 'old-' + randomUUID()
    const next = 'new-' + randomUUID()
    const wireLog = join(fixture.isolation.root, 'usage.wire')
    await fixture.start({ usage: true, steps: [], variants: [
      { startsWith: anchor, steps: [gate('seed-usage'), chunk('Seed done')] },
      { startsWith: next, steps: [gate('delta-usage'), chunk('Delta done')] },
    ] }, { fakeWireLog: wireLog })
    const threads = threadApi(fixture)
    const first = await threads.create({ localId: randomUUID(), title: 'Usage continuity', text: anchor })
    const thread = first.taskThread.sessionId
    using db = openDatabase(fixture.isolation.database)
    async function append(turn: string, rowid: number) {
      const binding = db.prepare('SELECT home_scope,agy_session_id FROM session_bindings WHERE owner_turn_id=?').get(turn)!
      const home = await realpath(join(fixture.isolation.root, 'session-cache', 'worker', 'run', String(binding.home_scope), 'home'))
      using generations = seedGeneration(home, String(binding.agy_session_id))
      generations.add(rowid, 'isolated-model', 40, 30, 2, randomUUID())
      return binding
    }
    const rowid = randomInt(1000, 10000)
    await expect.poll(() => fixture.reached('seed-usage'), poll).toBe(true)
    const firstBinding = await append(first.turn!.id, rowid)
    await fixture.release('seed-usage')
    await completed(fixture, thread, 'Seed done')
    const second = await threads.send(thread, randomUUID(), next)
    await expect.poll(() => fixture.reached('delta-usage'), poll).toBe(true)
    const secondBinding = await append(second.turn!.id, rowid + 3)
    expect(secondBinding).toEqual(firstBinding)
    await fixture.release('delta-usage')
    await completed(fixture, thread, 'Delta done')
    const usage = db.prepare(`
      SELECT a.turn_id,c.gen_rowid,c.home_scope,a.process_id,a.capture FROM usage_calls c
      JOIN usage_attempts a ON a.id=c.attempt_id WHERE a.role='worker' ORDER BY c.gen_rowid
    `).all()
    expect(usage).toEqual([first.turn, second.turn].map((turn, index) => ({
      turn_id: turn?.id, gen_rowid: rowid + index * 3, home_scope: firstBinding.home_scope,
      process_id: expect.any(String), capture: 'read',
    })))
    expect(usage[0]?.process_id).not.toBe(usage[1]?.process_id)
  } finally {
    await fixture.close()
  }
}, 18000)

it.skipIf(process.platform !== 'darwin').each(['scoped', 'project'] as const)(
  'uses the real %s Seatbelt to hide another chain inventory and report', async (mode) => {
    const fixture = await workbenchFixture()
    try {
      const { root, workspace, gateDir } = fixture.isolation
      const data = mode === 'project' ? join(root, 'data') : root
      const io = join(root, 'fixture-io')
      await mkdir(io)
      if (data !== root) await mkdir(data)
      const scenarioPath = join(io, 'scenario.json')
      const dumpPath = join(io, 'dump.json')
      const firstText = 'begin-' + randomUUID()
      const followup = 'continue-' + randomUUID()
      const inspect = 'private-files-' + randomUUID()
      const variants = [
        { startsWith: firstText, steps: [
          chunk('First complete'), { type: 'report', name: 'cached.md', content: randomUUID() },
        ] },
        { startsWith: followup, steps: [recall] },
      ]
      const scenario = { usage: true, steps: [], variants }
      await writeFile(scenarioPath, JSON.stringify(scenario))
      const project = mode === 'project' ? { roots: workspace, runtime: fileURLToPath(new URL('../../../', import.meta.url)), io, data } : undefined
      const projectCwd = project ? await realpath(workspace) : undefined
      const gates = project ? join(io, 'gates') : gateDir
      if (project) await mkdir(gates)
      await fixture.start(undefined, { project, fakeAgy: { scenarioPath, dumpPath, gateDir: gates } })
      const threads = threadApi(fixture)
      const first = await threads.create({ localId: randomUUID(), text: firstText, title: 'First chain', cwd: projectCwd })
      await completed(fixture, first.taskThread.sessionId, 'First complete')
      using db = openDatabase(fixture.isolation.database)
      const bindingFor = (turnId: string) => db.prepare(`
        SELECT b.* FROM session_bindings b JOIN task_chain_turns t ON t.chain_id=b.chain_id
        WHERE t.turn_id=? AND b.status='ready'
      `).get(turnId)
      const initial = bindingFor(first.turn!.id)!
      const cross = await threads.send(first.taskThread.sessionId, randomUUID(), followup)
      await completed(fixture, first.taskThread.sessionId, firstText)
      const saved = bindingFor(cross.turn!.id)!
      expect(saved.agy_session_id).toBe(initial.agy_session_id)
      expect(saved.last_process_id).not.toBe(initial.last_process_id)
      const oldHome = join(data, 'session-cache', 'worker', 'store', String(saved.home_scope), String(saved.agy_session_id) + '.json')
      const oldReport = join(workspace, 'reports', first.turn!.id, 'cached.md')
      const otherPaths = [oldHome, oldReport]
      const sentinels = await Promise.all(otherPaths.map((path) => readFile(path, 'utf8')))
      await writeFile(scenarioPath, JSON.stringify({ ...scenario, variants: [...variants, {
        startsWith: inspect, steps: [...otherPaths.map((path) => ({ type: 'private_path', path })), chunk('Both paths denied')],
      }] }))
      const another = await threads.create({ localId: randomUUID(), text: inspect, title: 'Another chain', cwd: projectCwd })
      await completed(fixture, another.taskThread.sessionId, 'Both paths denied')
      expect(await Promise.all(otherPaths.map((path) => readFile(path, 'utf8')))).toEqual(sentinels)
    } finally { await fixture.close() }
  }, 22000,
)

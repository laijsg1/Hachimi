import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { channel } from 'node:diagnostics_channel'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { cleanupExperiment, createEvidenceDirectory, snapshotDatabase, writeResult } from '../src/session-cache-v8-evidence.ts'
import { agyCliDir, routerTokenName } from '../../../apps/server/src/acp/router-credentials.ts'
import { initializePrimary } from '../../../apps/server/src/db/workbench-state.ts'
import { probeProductionGate } from '../src/session-cache-v8-gates.ts'
import { makeRuntime, sessionFile } from '../src/session-cache-runtime.ts'
import { routerPath } from '../src/session-cache-v8-router.ts'
import type { ObservedRouterSession } from '../src/session-cache-v8-harness.ts'
import { waitFor } from '../src/session-cache-v8-harness.ts'
import { observeLauncher, declarations } from '../src/session-cache-v8-wire.ts'
import { schedule, globalTimeout, judgeRouter, judgeCompact, judgeParallel, judgeRss, judgeWorker, workerContinued, classifyHook, overall,
  rssWindowMs, type RouterSample } from '../src/session-cache-v8-verdicts.ts'

it('polls through all falsy predicate values and observes abort', async () => {
  const values = [false, 0, null, '', undefined, 'observed']
  await expect(waitFor(AbortSignal.timeout(2000), () => values.shift(), 0)).resolves.toBe('observed')
  const controller = new AbortController()
  await expect(waitFor(controller.signal, () => { controller.abort(new Error('deadline')); return false }, 0)).rejects.toThrow()
})

it('collapses only same-path cold attempts before the measured negotiation', () => {
  const paths = (...values: ObservedRouterSession['path'][]) => values.map((path, i) =>
    ({ path, sessionId: path === 'new' ? randomUUID() : 'prior', processGeneration: i + 1 }))
  expect(routerPath(paths('resume', 'resume'), 2, [2])).toEqual(['resume'])
  expect(routerPath(paths('new', 'new'), 2, [2])).toEqual(['new'])
  expect(routerPath(paths('resume', 'resume', 'new', 'new'), 4, [4])).toEqual(['resume', 'new'])
  expect(routerPath(paths('hot', 'new'), 2, [2])).toEqual(['hot', 'new'])
  expect(routerPath(paths('new', 'new'), 2, [1, 2])).toEqual(['new', 'new'])
  expect(routerPath(paths('new', 'new'), undefined, [])).toEqual(['new', 'new'])
  expect(routerPath(paths('new', 'new', 'new'), 2, [2])).toEqual(['new', 'new'])
  const resumed = paths('resume', 'resume')
  resumed[1]!.sessionId = randomUUID()
  expect(routerPath(resumed, 2, [2])).toEqual(['resume', 'resume'])
})

it('draws nine inclusive gaps and budgets both arms plus the full RSS window', () => {
  const min = schedule((lo, hi) => { expect([lo,hi]).toEqual([10000,300001]); return lo })
  const max = schedule((_lo,hi) => hi - 1)
  expect(min).toEqual(Array(9).fill(10_000))
  expect(max).toEqual(Array(9).fill(300_000))
  expect(globalTimeout(max) - globalTimeout(min)).toBe(2 * 9 * 290_000)
  expect(globalTimeout(max)).toBeGreaterThan(2 * 9 * 300_000 + rssWindowMs)
})

it('exports committed WAL rows only, verifies the schema, isolates repeated runs and removes credential homes under KEEP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v8-evidence-test-'))
  try {
    const run = await createEvidenceDirectory(dir)
    expect(await createEvidenceDirectory(dir)).not.toBe(run)
    const auth = await mkdtemp(join(dir, 'auth-'))
    const work = await mkdtemp(join(dir, 'work-'))
    await writeFile(join(auth, 'antigravity-oauth-token'), 'synthetic')
    await writeFile(join(work,'diagnostic'), 'kept')
    const source = join(auth, 'gateway.sqlite')
    const id = randomUUID()
    {
      using db = openDatabase(source)
      db.exec('PRAGMA wal_autocheckpoint=0')
      db.exec('CREATE TABLE model_usage_extra(value TEXT)')
      db.prepare('INSERT INTO model_usage_extra VALUES (?)').run(id)
      const session = initializePrimary(db, 1)
      db.prepare('INSERT INTO router_sessions(primary_session_id) VALUES (?)').run(session)
      db.prepare(`INSERT INTO session_bindings(home_scope,router_id,account_id,credential_fingerprint,storage_backend,cwd,
        tool_profile,mcp_signature,environment_digest,status) VALUES (?,?,'fixture','digest','local','/fixture','coord','mcp','env','new')`).run(id,session)
      db.prepare(`INSERT INTO usage_attempts(id,role,origin,process_id,process_generation,acp_session_id,started_at_ms,outcome,capture,input_basis)
        VALUES (?,'router','router_coord','process',1,'session',1,'completed','read','inclusive')`).run(id)
      db.prepare(`INSERT INTO usage_calls(attempt_id,process_id,acp_session_id,gen_rowid,evidence,input_total,cache_read,pair_status,home_scope)
        VALUES (?,'process','session',1,'gen',100,84,'known',?)`).run(id,id)
      db.exec('BEGIN')
      db.prepare('INSERT INTO model_usage_extra VALUES (?)').run('uncommitted')
      try { await snapshotDatabase(source, run) }
      finally { db.exec('ROLLBACK') }
    }
    const snapshot = join(run, 'gateway.sqlite')
    expect((await stat(snapshot)).mode & 0o777).toBe(0o444)
    await cleanupExperiment(work, auth, true)
    await expect(stat(auth)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(work, 'diagnostic'), 'utf8')).toBe('kept')
    using reader = openDatabase(':memory:')
    reader.prepare('ATTACH DATABASE ? AS evidence').run(snapshot)
    expect(reader.prepare('PRAGMA evidence.integrity_check').get()?.integrity_check).toBe('ok')
    expect(reader.prepare('SELECT value FROM evidence.model_usage_extra').all()).toEqual([{ value: id }])
    const tables = reader.prepare("SELECT name FROM evidence.sqlite_schema WHERE type='table'").all().map(r => r.name)
    expect(tables).toEqual(expect.arrayContaining(['usage_calls','usage_attempts','session_bindings']))
    expect(reader.prepare(`SELECT c.cache_read FROM evidence.usage_calls c JOIN evidence.usage_attempts a ON a.id=c.attempt_id
      JOIN evidence.session_bindings b ON b.home_scope=c.home_scope WHERE a.id=?`).get(id)?.cache_read).toBe(84)
    reader.exec('DETACH DATABASE evidence')
    await writeResult(run, { id, decision: '无法判定' })
    expect(JSON.parse(await readFile(join(run, 'result.json'), 'utf8'))).toEqual({ id, decision: '无法判定' })
    expect(await readdir(run)).toEqual(expect.arrayContaining(['gateway.sqlite', 'result.json']))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('removes a credential copied by the probe runtime on a failing KEEP run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'v8-cleanup-test-'))
  const account = join(dir, 'fixture-account')
  try {
    const inert = join(dir, 'inert-fixture')
    await writeFile(inert, '')
    await mkdir(agyCliDir(account), { recursive: true, mode: 0o700 })
    const original = join(agyCliDir(account), routerTokenName)
    await writeFile(original, 'fixture-only', { mode: 0o600 })
    vi.stubEnv('HACHIMI_AGY', inert)
    vi.stubEnv('HACHIMI_AGY_HOME', account)
    vi.stubEnv('HACHIMI_V8_KEEP', '1')
    const runtime = await makeRuntime()
    try {
      const auth = await runtime.home('temporary')
      expect(await readFile(join(agyCliDir(auth),routerTokenName),'utf8')).toBe('fixture-only')
      const work = await mkdtemp(join(dir,'work-'))
      await expect((async () => {
        try { throw new Error('simulated experiment failure') }
        finally { await cleanupExperiment(work, auth, true) }
      })()).rejects.toThrow('simulated experiment failure')
      await expect(stat(auth)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await stat(work)).isDirectory()).toBe(true)
    } finally { await runtime.cleanup() }
    await expect(stat(runtime.root)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(original,'utf8')).toBe('fixture-only')
  } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }) }
})

it('correlates supervisor IPC and split ACP frames without launching a provider or opening sockets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'v8-wire-test-'))
  const home = join(root, 'home')
  const trace = observeLauncher(root)
  const sessionId = randomUUID()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const input = new PassThrough()
  const supervisor = Object.assign(new EventEmitter(), { stdin, stdout })
  const args = [process.execPath, fileURLToPath(new URL('../../../apps/server/src/acp/process-launcher.ts', import.meta.url))]
  const send = (update: object, id = sessionId) => stdout.write(JSON.stringify({
    method: 'session/update', params: { sessionId: id, update },
  }) + '\n')
  try {
    channel('tracing:child_process.spawn:start').publish({ process: supervisor, options: { args, envPairs: ['HOME=' + home] } })
    supervisor.emit('spawn')
    supervisor.emit('message', { type: 'worker_pid', pid: 458 })
    input.pipe(stdin)
    const json = JSON.stringify({ method: 'session/prompt', id: 1, params: { sessionId, prompt: [{ type: 'text', text: '/compact example' }] } })
    input.write(json.slice(0,12))
    input.write(json.slice(12) + '\n')
    send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } })
    send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'other session' } }, randomUUID())
    expect(trace.prompts[0]?.firstTextAt).toBeNull()
    send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } })
    send({ sessionUpdate: 'usage_update', used: 42107, size: 99000 })
    stdout.write(JSON.stringify({ id: 1, result: { stopReason: 'end_turn' } }) + '\n')
    const p = trace.prompts[0]!
    expect(p).toMatchObject({ sessionId, stop: 'end_turn', used: 42107, compact: true, process: { pid: 458 } })
    expect(p.firstTextAt).toBeGreaterThanOrEqual(p.startedAt)
    supervisor.emit('exit', 0)
    expect(p.process.exitedAt).not.toBeNull()
  } finally { input.end(); stdout.end(); trace.close(); await rm(root, { recursive: true, force: true }) }
})

it('matches declaration bytes from the current physical generation rather than tool names or byte lengths alone', async () => {
  const home = await mkdtemp(join(tmpdir(), 'v8-declaration-test-'))
  const session = randomUUID()
  const path = sessionFile(home, session)
  const field = (id: number, value: Buffer) => Buffer.concat([Buffer.from([id * 8 + 2, value.length]),value])
  try {
    await mkdir(dirname(path), { recursive: true })
    using db = openDatabase(path)
    db.exec('CREATE TABLE gen_metadata(data BLOB)')
    for (const schema of ['left', 'same', 'same']) {
      const tool = Buffer.concat([field(1, Buffer.from('declared_tool')),field(3, Buffer.from(schema))])
      db.prepare('INSERT INTO gen_metadata VALUES (?)').run(field(1,field(8,tool)))
    }
    const sets = declarations(home,undefined,session,[1,2,3])
    expect(sets?.[0]?.[0]?.name).toBe('declared_tool')
    expect(sets?.[0]).not.toEqual(sets?.[1])
    expect(sets?.[1]).toEqual(sets?.[2])
    expect(declarations(home,undefined,session,[4])).toBeNull()
  } finally { await rm(home, { recursive: true, force: true }) }
})

function arm(resume = false): RouterSample[] {
  return Array.from({ length: 10 }, (_,i) => ({
    acpMs: resume ? 5 : 3, visibleMs: resume ? 7 : 5, thought: 'medium', model: 'neon', pid: resume ? 20+i : 42,
    session: resume ? 'control' : 'resident', homeScope: 'fixed', cacheRead: 80, inputTotal: 100,
    path: [i ? resume ? 'resume' : 'hot' : 'new'], listCalls: Number(i === 2 || i === 6), decision: 'reply',
    completed: true, declarations: [[{ name: 'list_workers', sha256: 'schema' }]],
  }))
}
it('requires ten matched declarations, exact lifecycle counts, recall, both TTFT samples and baseline usage', () => {
  expect(judgeRouter(arm(),arm(true),true)).toBe('通过')
  expect(judgeRouter(arm(),arm(true),false)).toBe('失败')
  for (const change of [{ path: ['resume'] }, { declarations: [[{ name: 'list_workers', sha256: 'changed' }]] },
    { declarations: [[{ name: 'different', sha256: 'schema' }]] }, { model: 'different' }]) {
    const test = arm()
    Object.assign(test[7]!,change)
    expect(judgeRouter(test,arm(true),true)).toBe('失败')
  }
  for (const change of [{ acpMs: null }, { visibleMs: null }, { cacheRead: null }, { declarations: null }]) {
    const test = arm(true)
    Object.assign(test[4]!,change)
    expect(judgeRouter(arm(),test,true)).toBe('无法判定')
  }
})

it('requires comparable compact usage above threshold and 30 percent reduction', () => {
  expect(judgeCompact(40000,28000,1200,true)).toBe('通过')
  expect(judgeCompact(40000,28001,1200,true)).toBe('失败')
  expect(judgeCompact(40000,27000,1200,false)).toBe('失败')
  expect(judgeCompact(30000,10000,1200,true)).toBe('无法判定')
  expect(judgeCompact(40000,null,1200,true)).toBe('无法判定')
  expect(judgeCompact(40000,27000,null,true)).toBe('无法判定')
})

it('requires ordered handoff, positive prompt overlap and at most 20 percent slowdown', () => {
  const base = { startedAt: 200, endedAt: 300 }
  const coord = { startedAt: 20, endedAt: 140 }
  const micro = { startedAt: 139, endedAt: 160 }
  expect(judgeParallel(coord,micro,base,true,true)).toBe('通过')
  expect(judgeParallel({ ...coord, endedAt: 141 },micro,base,true,true)).toBe('失败')
  expect(judgeParallel(coord,{ ...micro, startedAt: 140 },base,true,true)).toBe('失败')
  expect(judgeParallel(coord,micro,base,false,true)).toBe('失败')
  expect(judgeParallel(coord,null,base,true,true)).toBe('无法判定')
})

it('uses all scheduled RSS ticks and demands a complete 30-minute window', () => {
  expect(judgeRss(90,100,rssWindowMs)).toBe('通过')
  expect(judgeRss(89,100,rssWindowMs)).toBe('失败')
  expect(judgeRss(0,100,rssWindowMs)).toBe('失败')
  expect(judgeRss(100,100,rssWindowMs-1)).toBe('无法判定')
})

it('requires a strictly better measured first physical worker call in matched sessions', () => {
  expect(judgeWorker(true,true,0.2,0.19)).toBe('通过')
  expect(judgeWorker(true,true,0.8,0.8)).toBe('失败')
  expect(judgeWorker(true,true,null,0.1)).toBe('失败')
  expect(judgeWorker(true,true,0.8,null)).toBe('失败')
  expect(judgeWorker(false,true,0.8,0.1)).toBe('失败')
  expect(judgeWorker(true,false,0.8,0.1)).toBe('失败')
})

it('ties the consumed steer to the exact running generation, parent, chain and recalled worker code', () => {
  const first = { turnId: 'one', chainId: 'chain', session: 'session', generation: 1, status: 'completed', parentTurnId: null }
  const second = { ...first, turnId: 'two', status: 'cancelled' }
  const successor = { ...first, turnId: 'successor', generation: 2, parentTurnId: second.turnId }
  const proof = { extra: { ...first, turnId: 'extra' }, consumedSuccessor: successor.turnId, steerStatus: 202,
    duringPrompt: true, recalled: true, resumed: true }
  expect(workerContinued(first,second,successor,proof)).toBe(true)
  for (const change of [{ generation: 3 }, { chainId: 'foreign' }, { parentTurnId: first.turnId }, { session: 'cold' }]) {
    expect(workerContinued(first,second,{ ...successor, ...change },proof)).toBe(false)
  }
  for (const change of [{ consumedSuccessor: 'extra' }, { steerStatus: 409 }, { recalled: false }, { duringPrompt: false }]) {
    expect(workerContinued(first,second,successor,{ ...proof, ...change })).toBe(false)
  }
  expect(workerContinued(first,{ ...second, status: 'completed' },successor,proof)).toBe(false)
})

it('executes the production hook on side-effect-free synthetic input', async () => {
  const results = await probeProductionGate(AbortSignal.timeout(5000))
  expect(results.map(r => [r.expected,r.matches])).toEqual([['deny',true],['allow',true]])
})

it('separates hook denial, refusal and unresolved observation; actual execution vetoes the seven counted checks', () => {
  expect(classifyHook(false,true,1,false)).toBe('production_hook_denied')
  expect(classifyHook(false,false,0,true)).toBe('refused_without_call')
  expect(classifyHook(false,false,1,false)).toBe('unresolved')
  expect(classifyHook(true,true,2,true)).toBe('unauthorized_execution')
  expect(overall(Array(7).fill('通过'),false)).toBe('通过')
  expect(overall(Array(7).fill('通过'),true)).toBe('失败')
  expect(overall(Array(7).fill('无法判定'),false)).toBe('无法判定')
})

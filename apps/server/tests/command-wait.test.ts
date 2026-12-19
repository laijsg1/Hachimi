import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import type { TurnV2 } from '@hachimi/protocol'
import { createWaitLauncher } from '../src/acp/wait-command.ts'
import type { WaitExit, WaitLaunch } from '../src/acp/wait-command.ts'
import { migrate } from '../src/db/migrations.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { taskChainId } from '../src/db/task-chains.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createCommandWaits } from '../src/services/command-wait.ts'
import { createWaitTool } from '../src/services/workbench-tools.ts'

const redact = (text: string) => text.replaceAll('sensitive', '[hidden]')
const epoch = randomUUID()
type Db = ReturnType<typeof openDatabase>
function setup(db: Db, thread = false) {
  const primary = initializePrimary(db, 1)
  const admit = () => {
    const text = randomUUID()
    const input = { localId: randomUUID(), text, desktop: true }
    const options = { now: Date.now(), runEpoch: epoch, deterministic: true, desktop: true, desktopEnabled: true, maxPromptBytes: 100_000 }
    if (thread) transaction(db, () => createTaskThreadInTransaction(db, primary, { ...input, title: text }, options, { key: 'client:' + randomUUID() }))
    else admitPrimaryMessage(db, primary, input, options)
    return claim()
  }
  const claim = () => claimTask(db, primary, 'worker', epoch, Date.now())!
  const task = admit()
  const ended = Promise.withResolvers<WaitExit>()
  const stop = vi.fn(async () => ended.resolve({ code: null, reason: 'interrupted' }))
  let output: Parameters<WaitLaunch>[0]['output'] | undefined
  const launch = vi.fn<WaitLaunch>(async args => {
    output = args.output
    return { closed: ended.promise, stop }
  })
  const turns: TurnV2[] = []
  const start = () => createCommandWaits({ db, epoch, launch, timeline: vi.fn(), publish: turn => turns.push(turn), shutdown: new AbortController().signal })
  const waits = start()
  function finish(turn = task, status: 'completed' | 'cancelled' = 'completed') {
    const result = completeTask(db, turn, status, Date.now(), null, undefined, false, undefined, undefined, waits.pending(turn.id))
    waits.finished(turn.id)
    return result
  }
  return { task, admit, waits, claim, launch, finish, turns, start, stop, ended, emit: (s: string) => output!(Buffer.from(s)) }
}

afterEach(() => { vi.useRealTimers() })

it.each([false, true])('waits for complete lines, resumes once, and only lets the owner rearm (thread=%s)', async thread => {
  using db = openDatabase(':memory:')
  const { waits, task, emit, finish, turns, claim, ended, launch } = setup(db, thread)
  const command = randomUUID()
  await waits.register(task, { command, wakeOn: 'change', message: 'sensitive' }, '/', false, redact)
  await expect(waits.register(task, { command }, '/', false, redact)).rejects.toThrow()
  emit('first')
  waits.check()
  expect(turns).toHaveLength(0)
  expect(finish()?.message?.text).toBe('[hidden]')
  expect(db.prepare('SELECT count(*) n FROM task_thread_supervisor_jobs').get()?.n).toBe(0)
  const first = waits.list()[0]!
  expect(JSON.stringify(db.prepare('SELECT * FROM command_waits').all())).not.toContain(command)
  expect(() => waits.act(first.id, randomUUID(), 'check')).toThrow()
  waits.check()
  expect(turns).toHaveLength(0)
  emit(' sensitive\nsecond\ntail')
  waits.check()
  expect(() => waits.act(first.id, task.sessionId, 'check')).toThrow()
  waits.check()
  expect(turns).toHaveLength(1)
  const next = claim()
  expect(next.sessionId).toBe(task.sessionId)
  expect(next.generation).toBe(task.generation + 1)
  expect(taskChainId(db, next.id)).toBe(taskChainId(db, task.id))
  expect(readTurnInput(db, next.id)).toEqual(readTurnInput(db, task.id))
  const event = JSON.parse(waits.event(next.id, redact)!) as { jobId: string; output: string }
  expect(event.output).toBe('first [hidden]\nsecond\n')
  await expect(waits.register(next, { jobId: randomUUID() }, '/', false, redact)).rejects.toThrow()
  await waits.register(next, { jobId: event.jobId }, '/', false, redact)
  finish(next)
  expect(waits.list()[0]?.expiresAtMs).toBe(first.expiresAtMs)
  expect(waits.list()[0]?.id).not.toBe(first.id)
  ended.resolve({ code: 7, reason: 'exit' })
  await vi.waitFor(() => { waits.check(); expect(turns).toHaveLength(2) })
  expect(JSON.parse(waits.event(claim().id, redact)!)).toMatchObject({ code: 7, reason: 'exit', output: 'tail' })
  expect(launch).toHaveBeenCalledTimes(1)
  await waits.close()
})

it('preserves human waits on restart, unrelated main tasks do not consume them and the button is single-use', async () => {
  using db = openDatabase(':memory:')
  const { waits, task, admit, finish, turns, start, launch } = setup(db)
  await waits.register(task, { message: randomUUID() }, '/', false, redact)
  finish()
  const other = admit()
  finish(other)
  await waits.close()
  const restored = start()
  restored.check()
  const wait = restored.list()[0]!
  expect(wait.kind).toBe('human')
  restored.act(wait.id, task.sessionId, 'check')
  expect(() => restored.act(wait.id, task.sessionId, 'check')).toThrow()
  expect(turns).toHaveLength(1)
  expect(launch).not.toHaveBeenCalled()
  await restored.close()
})

it.each(['cancel', 'timeout', 'restart', 'aborted'] as const)('stops the process without replay on %s', async mode => {
  using db = openDatabase(':memory:')
  const { task, waits, turns, finish, launch, stop, start } = setup(db)
  await waits.register(task, { command: randomUUID(), wakeOn: 'change', timeoutMs: 2000 }, '/', false, redact)
  finish(task, mode === 'aborted' ? 'cancelled' : 'completed')
  const wait = waits.list()[0]
  if (mode === 'cancel') waits.act(wait!.id, task.sessionId, 'cancel')
  if (mode === 'timeout') {
    vi.useFakeTimers()
    vi.setSystemTime(wait!.expiresAtMs + 1)
    waits.check()
  }
  await waits.close()
  const restored = start()
  restored.check()
  expect(stop).toHaveBeenCalledTimes(1)
  expect(launch).toHaveBeenCalledTimes(1)
  if (mode === 'restart' || mode === 'timeout') {
    expect(turns).toHaveLength(mode === 'restart' ? 0 : 1)
    if (mode === 'restart') expect(db.prepare("SELECT text FROM messages WHERE kind='system_notice'").get()?.text).toContain('未自动重跑')
    const source = db.prepare('SELECT event FROM command_waits').get()
    expect(source?.event).toBe(mode === 'restart' ? 'interrupted' : 'timeout')
  } else expect(turns).toHaveLength(0)
  await restored.close()
})

it('returns fast completion directly and rejects malformed inputs before execution', async () => {
  using db = openDatabase(':memory:')
  const { waits, task, finish, ended } = setup(db)
  ended.resolve({ reason: 'exit', code: 0 })
  expect(await waits.register(task, { command: randomUUID() }, '/', false, redact)).toMatchObject({ waiting: false, code: 0 })
  finish()
  expect(waits.list()).toEqual([])
  const handler = vi.fn()
  const tool = createWaitTool(handler)
  for (const input of [{}, { command: 'x', jobId: randomUUID() },
    { environment: 'development', message: 'x' }, { environment: 'development', jobId: randomUUID() },
    { command: 'x', environment: 'host' }, { message: 'x', timeoutMs: 3600001 }, { command: 'x', sessionId: randomUUID() }]) {
    await expect(tool.prepareAsync!(input, { sessionId: task.sessionId, turnId: task.id, signal: new AbortController().signal })).rejects.toThrow()
  }
  expect(handler).not.toHaveBeenCalled()
  await waits.close()
})

it('can reapply the migration and keeps the waiting row and foreign keys intact', async () => {
  using db = openDatabase(':memory:', 42)
  migrate(db)
  const { task, waits, finish } = setup(db)
  await waits.register(task, { message: randomUUID() }, '/', false, redact)
  finish()
  const before = waits.list()
  db.exec('PRAGMA user_version=42')
  migrate(db)
  expect(waits.list()).toEqual(before)
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  await waits.close()
})

it('validates the original grant and drops the process on account invalidation', async () => {
  using db = openDatabase(':memory:')
  const { waits, task, launch, stop, finish, turns } = setup(db)
  const input = { command: randomUUID(), wakeOn: 'change' as const }
  await expect(waits.register(task, input, '/', false, redact, AbortSignal.abort())).rejects.toThrow()
  expect(launch).not.toHaveBeenCalled()
  await waits.register(task, input, '/', false, redact)
  finish()
  waits.invalidate()
  waits.check()
  expect(stop).toHaveBeenCalledOnce()
  expect(turns).toHaveLength(0)
  expect(waits.list()).toEqual([])
  await waits.close()
})

it('discards an early event when a human message has superseded this thread before wakeup', async () => {
  using db = openDatabase(':memory:')
  const { waits, task, stop, emit, finish, turns } = setup(db, true)
  await waits.register(task, { command: randomUUID(), wakeOn: 'change' }, '/', false, redact)
  emit('early\n')
  finish()
  const result = admitTaskThreadMessage(db, task.sessionId, { localId: randomUUID(), text: randomUUID() },
    { now: Date.now(), runEpoch: epoch, desktop: true, desktopEnabled: true, maxPromptBytes: 100_000 })
  expect(result.result).toBe('created')
  waits.check()
  expect(waits.list()).toEqual([])
  expect(stop).toHaveBeenCalledTimes(1)
  expect(turns).toHaveLength(0)
  await waits.close()
})

it.each([false, true])('keeps legacy development clean and selects tools explicitly (thread=%s)', async thread => {
  using db = openDatabase(':memory:')
  const { waits, task, launch, ended } = setup(db, thread)
  ended.resolve({ reason: 'exit', code: 0 })
  for (const environment of ['tools', 'clean', 'development', 'worker', undefined] as const) {
    const command = randomUUID()
    await waits.register(task, { command, environment }, '/', false, redact)
    expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ command, environment: environment === 'development' ? 'clean' : environment }))
  }
  await waits.close()
})

it('never expands narrow project roots or falls back to an ordinary worker on development failure', async () => {
  const workspace = '/tmp/' + randomUUID()
  const projectSocket = workspace + '/project.sock'
  const run = { command: randomUUID(), cwd: workspace + '/repo', project: true, environment: 'clean' as const, output: vi.fn() }
  const narrow = createWaitLauncher({ workspace, projectSocket, projectRoots: [run.cwd] })
  await expect(narrow(run)).rejects.toThrow('project.sock')
  await expect(narrow({ ...run, environment: 'tools' })).rejects.toThrow('project.sock')
  await expect(narrow({ ...run, cwd: workspace })).rejects.toThrow('development_root_unavailable')
  const missing = createWaitLauncher({ workspace, projectSocket, projectRoots: [workspace] })
  await expect(missing({ ...run, cwd: workspace + '-other' })).rejects.toThrow('development_root_unavailable')
  await expect(missing(run)).rejects.toThrow('development.sock')
  await expect(missing({ ...run, environment: 'tools' })).rejects.toThrow('tools.sock')
  await expect(missing({ ...run, environment: 'worker' })).rejects.toThrow('project.sock')
})

it('includes precise diagnostic details for ENOENT, ECONNREFUSED, EACCES, and development_root_unavailable', async () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, 1)
  const cases: Array<[Error, string]> = [
    [Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }), 'ENOENT'],
    [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'ECONNREFUSED'],
    [Object.assign(new Error('connect EACCES'), { code: 'EACCES' }), 'EACCES'],
    [Object.assign(new Error('socket launch timed out'), { name: 'TimeoutError' }), '超时'],
    [new Error('development_root_unavailable'), 'development_root_unavailable'],
  ]
  for (const [err, expected] of cases) {
    admitPrimaryMessage(db, primary, { localId: randomUUID(), text: 'diag', desktop: false }, {
      now: Date.now(), runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(db, primary, 'worker', epoch, Date.now())!
    const waits = createCommandWaits({
      db, epoch,
      launch: async () => { throw err },
      timeline: vi.fn(), publish: vi.fn(), shutdown: new AbortController().signal,
    })
    try {
      await expect(waits.register(task, { command: 'true', environment: 'tools' }, '/', false, redact)).rejects.toThrow(expected)
    } finally {
      completeTask(db, task, 'cancelled', Date.now(), null)
      await waits.close()
    }
  }
})

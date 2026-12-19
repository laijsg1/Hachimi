import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { TurnV2 } from '@hachimi/protocol'
import { createWaitLauncher } from '../src/acp/wait-command.ts'
import type { WaitExit, WaitLaunch } from '../src/acp/wait-command.ts'
import { commandWaitVersion } from '../src/db/command-wait-ops.ts'
import { activeCommandWaits, hasCommandWaitSchema, waitSource } from '../src/db/command-waits.ts'
import { latestVersion, migrate } from '../src/db/migrations.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { taskChainId } from '../src/db/task-chains.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createCommandWaits } from '../src/services/command-wait.ts'
import { withRedactor } from '../src/services/connector-redaction.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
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

const tempDirs: string[] = []
function makeTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  for (const dir of tempDirs.splice(0).reverse()) rmSync(dir, { recursive: true, force: true })
})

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

function hasCommandWaitTable(db: Db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='command_waits'").get())
}

it('repairs and migrates command_waits idempotently from main v42, main v43, feature v43..v49, and broken v50', async () => {
  const dir = makeTempDir('hachimi-cmd-wait-mig-')

  // (a) Main v42 -> v50
  {
    const dbPath = join(dir, 'main-v42.sqlite')
    {
      using db42 = openDatabase(dbPath, 42)
      expect(db42.prepare('PRAGMA user_version').get()).toEqual({ user_version: 42 })
      expect(hasCommandWaitTable(db42)).toBe(false)
      expect(hasCommandWaitSchema(db42)).toBe(false)
    }
    using db50 = openDatabase(dbPath)
    expect(db50.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
    expect(hasCommandWaitTable(db50)).toBe(true)
    expect(hasCommandWaitSchema(db50)).toBe(true)
    expect(activeCommandWaits(db50)).toEqual([])
    expect(db50.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const { waits, task, finish, claim } = setup(db50)
    await waits.register(task, { message: 'after-v42-upgrade' }, '/', false, redact)
    finish()
    expect(activeCommandWaits(db50)).toHaveLength(1)
    waits.act(waits.list()[0]!.id, task.sessionId, 'check')
    expect(waitSource(db50, claim().id)).toMatchObject({ event: 'check', message: 'after-v42-upgrade' })
    await waits.close()
  }

  // (b) Main v43 (with populated command_waits row preserved) -> v50
  {
    const dbPath = join(dir, 'main-v43.sqlite')
    let waitId = ''
    let sessionId = ''
    let expectedExpiresAt = 0
    {
      using db43 = openDatabase(dbPath, commandWaitVersion)
      expect(db43.prepare('PRAGMA user_version').get()).toEqual({ user_version: commandWaitVersion })
      expect(hasCommandWaitSchema(db43)).toBe(true)
      const { waits, task, finish } = setup(db43)
      await waits.register(task, { message: 'wait-at-v43' }, '/', false, redact)
      finish()
      const listed = waits.list()[0]!
      waitId = listed.id
      sessionId = task.sessionId
      expectedExpiresAt = listed.expiresAtMs
      expect(activeCommandWaits(db43)).toHaveLength(1)
      await waits.close()
    }
    using db50 = openDatabase(dbPath)
    expect(db50.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
    expect(hasCommandWaitSchema(db50)).toBe(true)
    expect(db50.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const active = activeCommandWaits(db50)
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ id: waitId, sessionId, expiresAtMs: expectedExpiresAt })
    const restored = createCommandWaits({
      db: db50, epoch, launch: vi.fn(), timeline: vi.fn(), publish: vi.fn(), shutdown: new AbortController().signal,
    })
    restored.act(waitId, sessionId, 'check')
    const resumed = claimTask(db50, sessionId, 'worker', epoch, Date.now())!
    expect(waitSource(db50, resumed.id)).toMatchObject({ event: 'check', sessionId, message: 'wait-at-v43' })
    await restored.close()
  }

  // (c) Feature-branch v43..v49 (without command_waits) -> v50
  for (const version of [43, 44, 45, 46, 47, 48, 49] as const) {
    const dbPath = join(dir, `feature-v${version}.sqlite`)
    {
      using dbVer = openDatabase(dbPath, version)
      dbVer.exec('DROP TABLE command_waits')
      expect(dbVer.prepare('PRAGMA user_version').get()).toEqual({ user_version: version })
      expect(hasCommandWaitTable(dbVer)).toBe(false)
      expect(hasCommandWaitSchema(dbVer)).toBe(false)
    }
    using db50 = openDatabase(dbPath)
    expect(db50.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
    expect(hasCommandWaitTable(db50)).toBe(true)
    expect(hasCommandWaitSchema(db50)).toBe(true)
    expect(activeCommandWaits(db50)).toEqual([])
    expect(db50.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const { waits, task, finish, claim } = setup(db50)
    await waits.register(task, { message: `repaired-from-${version}` }, '/', false, redact)
    finish()
    waits.act(waits.list()[0]!.id, task.sessionId, 'check')
    expect(waitSource(db50, claim().id)).toMatchObject({ event: 'check', message: `repaired-from-${version}` })
    await waits.close()
  }

  // (d) Already-at-v50 DB missing command_waits reopened via openDatabase
  {
    const dbPath = join(dir, 'broken-v50.sqlite')
    {
      using dbBroken = openDatabase(dbPath)
      dbBroken.exec('DROP TABLE command_waits')
      expect(dbBroken.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
      expect(hasCommandWaitTable(dbBroken)).toBe(false)
      expect(hasCommandWaitSchema(dbBroken)).toBe(false)
    }
    using dbRepaired = openDatabase(dbPath)
    expect(dbRepaired.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
    expect(hasCommandWaitTable(dbRepaired)).toBe(true)
    expect(hasCommandWaitSchema(dbRepaired)).toBe(true)
    expect(activeCommandWaits(dbRepaired)).toEqual([])
    expect(dbRepaired.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const { waits, task, finish, claim } = setup(dbRepaired)
    await waits.register(task, { message: 'repaired-v50' }, '/', false, redact)
    finish()
    waits.act(waits.list()[0]!.id, task.sessionId, 'check')
    expect(waitSource(dbRepaired, claim().id)).toMatchObject({ event: 'check', message: 'repaired-v50' })
    await waits.close()
  }
})

it('redacts vault credentials containing quotes, backslashes, and newlines before JSON serialization into wait_event prompts', async () => {
  const dir = makeTempDir('hachimi-cmd-wait-redact-')
  const keysPath = join(dir, 'keys.json')
  writeFileSync(keysPath, JSON.stringify({
    currentKeyId: 'k1',
    keys: { k1: randomBytes(32).toString('base64') },
  }), { mode: 0o600 })
  const vault = createVaultStore(dir, keysPath)
  const trickySecret = 'tok"quote\\slash\nnewline'
  const jsonEscapedSecret = JSON.stringify(trickySecret).slice(1, -1)
  vault.write({ recordId: 'tricky', kind: 'api_credential', bindingHash: 'a'.repeat(64) }, Buffer.from(trickySecret, 'utf8'))

  using db = openDatabase(':memory:')
  const { waits, task, finish, emit, claim } = setup(db)
  await withRedactor(
    vault,
    r => waits.register(task, { command: randomUUID(), wakeOn: 'change', message: `wait:${trickySecret}` }, '/', false, r),
  )
  const completed = finish()
  expect(completed?.message?.text).not.toContain(trickySecret)
  expect(completed?.message?.text).not.toContain('quote')

  emit(`prefix-${trickySecret}-suffix\n`)
  waits.check()
  const next = claim()
  expect(next.generation).toBe(task.generation + 1)

  const eventJson = withRedactor(vault, r => waits.event(next.id, r)!)
  expect(eventJson).toBeDefined()
  expect(eventJson).not.toContain(trickySecret)
  expect(eventJson).not.toContain(jsonEscapedSecret)
  expect(eventJson).not.toContain('quote')
  expect(eventJson).not.toContain('newline')
  expect(JSON.parse(eventJson)).toMatchObject({
    output: 'prefix-[已隐藏]-suffix\n',
    message: 'wait:[已隐藏]',
  })

  // End-to-end check through createPrimaryWorker verifying resumed Worker prompt <wait_event>
  const events = createGatewayEvents()
  const { signal } = new AbortController()
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), signal, 100_000, () => {})
  let capturedPromptText = ''
  const worker = createPrimaryWorker({
    db,
    events,
    permissions,
    workspace: dir,
    fake: false,
    desktopAutomationEnabled: false,
    attachments: createAttachmentStore(db, dir),
    modelRouter: new AdaptiveModelRouter(db),
    vault,
    waits,
    executor: {
      async execute(turn) {
        capturedPromptText = (turn.blocks ?? [])
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map(b => b.text)
          .join('\n')
        return 'completed'
      },
      async close() {},
    },
  })
  try {
    await expect(worker.execute(next, signal, { drained: true })).resolves.toMatchObject({ status: 'completed' })
  } finally {
    permissions.close()
  }
  expect(capturedPromptText).toContain('<wait_event>')
  expect(capturedPromptText).toContain('prefix-[已隐藏]-suffix')
  expect(capturedPromptText).not.toContain(trickySecret)
  expect(capturedPromptText).not.toContain(jsonEscapedSecret)
  expect(capturedPromptText).not.toContain('quote')
  expect(capturedPromptText).not.toContain('newline')
  await waits.close()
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

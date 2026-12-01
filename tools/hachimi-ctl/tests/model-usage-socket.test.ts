import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { connectAcpClient } from '@hachimi/server/acp/client'
import { AgyAcpExecutor } from '../../../apps/server/src/acp/agy-acp-executor.ts'
import { createExecutorServer } from '../../../apps/server/src/acp/executor-server.ts'
import { launchSocketExecutor, waitForExecutor } from '../../../apps/server/src/acp/executor-socket.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { beginModelUsage, finishModelUsage } from '../../../apps/server/src/db/model-usage.ts'
import { seedGeneration } from '../../../apps/server/tests/support/usage-generation.ts'
import { createIsolation } from '../src/isolated-process.ts'
import { chunk, gate } from './support/workbench.ts'

const exists = (path: string) => access(path).then(() => true, () => false)
const poll = { timeout: 6000, interval: 20 }

async function projectSocket(options: { crash?: boolean } = {}) {
  const isolation = await createIsolation()
  const reportScope = randomUUID()
  const scope = { cwd: isolation.workspace, reportScope }
  const barrier = randomUUID()
  const socketPath = join(isolation.root, 'project.sock')
  const scenarioPath = join(isolation.root, 'scenario.json')
  const dumpPath = join(isolation.root, 'dump.json')
  const homeReady = Promise.withResolvers<string>()
  const beforeRemove = Promise.withResolvers<unknown>()
  const removed = Promise.withResolvers<void>()
  const db = openDatabase(isolation.database)
  const launch = { executable: isolation.executable, args: ['acp', '--sandbox'], cwd: isolation.workspace,
    environment: isolation.environment, fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir } }
  const { server, close } = createExecutorServer(launch, true, undefined, async (socket) => {
    const scopeBytes: unknown = socket.read()
    expect(Buffer.isBuffer(scopeBytes)).toBe(true)
    expect(JSON.parse(String(scopeBytes))).toEqual(scope)
    const home = await mkdtemp(join(isolation.root, 'worker-home-'))
    homeReady.resolve(home)
    return {
      options: { ...launch, home },
      scope: { ...scope, validate: (cwd) => ({ cwd }) },
      async cleanup() {
        beforeRemove.resolve(db.prepare('SELECT outcome,capture,expected_calls FROM usage_attempts').all())
        try { await rm(home, { recursive: true, force: true }) }
        finally { removed.resolve() }
      },
    }
  })
  await mkdir(join(isolation.workspace, 'reports'))
  await writeFile(scenarioPath, JSON.stringify({ steps: [
    gate(barrier), options.crash ? { type: 'fault', mode: 'exit' } : chunk('Socket prompt complete'),
  ] }))
  const listening = once(server, 'listening')
  server.listen(socketPath)
  await listening
  await waitForExecutor(socketPath)
  return {
    socketPath, scope, launch, db, home: homeReady.promise, removed: removed.promise, beforeRemove: beforeRemove.promise,
    reached: () => exists(join(isolation.gateDir, barrier + '.reached')),
    release: () => writeFile(join(isolation.gateDir, barrier + '.release'), ''),
    async close() {
      const closed = once(server, 'close')
      close()
      await closed
      db.close()
      await isolation.cleanup()
    },
  }
}

it.each([false, true])('collects the project owner HOME before removal with process crash=%s', async (crash) => {
  const fixture = await projectSocket({ crash })
  const { db } = fixture
  const secret = 'must-not-transit-' + randomUUID()
  const model = 'measured-' + randomUUID()
  const rowid = randomInt(50)
  const worker = new AgyAcpExecutor({
    ...fixture.launch,
    executorSocket: fixture.socketPath, projectSocketScope: fixture.scope,
    usageSink: {
      begin(attempt) { beginModelUsage(db, attempt) },
      finish(attempt, capture) { finishModelUsage(db, attempt, capture) },
    },
  }, () => {}, () => {})
  try {
    const run = worker.execute({
      usage: { role: 'worker', origin: 'primary_worker', workerAttemptNo: 2 }, sessionId: randomUUID(),
      freshProcess: true, text: 'Structured socket test', signal: AbortSignal.timeout(10_000),
      cwd: fixture.scope.cwd, onUpdate() {}, async onPermission() { return { outcome: 'cancelled' } },
    })
    await expect.poll(fixture.reached, poll).toBe(true)
    const home = await fixture.home
    const attempt = db.prepare('SELECT * FROM usage_attempts').get()!
    {
      using generations = seedGeneration(home, String(attempt.acp_session_id))
      generations.add(rowid, model, 12, 4, 1, secret)
      await fixture.release()
      expect(await run).toBe(crash ? 'interrupted_unknown' : 'completed')
    }
    await fixture.removed
    expect(await fixture.beforeRemove).toEqual([{
      outcome: crash ? 'interrupted_unknown' : 'completed', capture: crash ? 'partial' : 'read', expected_calls: crash ? null : 1,
    }])
    expect(await exists(home)).toBe(false)
    const rows = db.prepare('SELECT * FROM usage_calls').all()
    expect(rows).toMatchObject([{
      process_id: attempt.process_id, gen_rowid: rowid, model, input_miss: 12, cache_read: 4, pair_status: 'known',
    }])
    expect(JSON.stringify(rows)).not.toContain(secret)
    expect(JSON.stringify(rows)).not.toContain(home)
  } finally {
    await worker.close()
    await fixture.close()
  }
}, 15000)

it.each([false, true])('removes the project HOME without an ACK with disconnect=%s', async (disconnect) => {
  const fixture = await projectSocket()
  const transport = await launchSocketExecutor(fixture.socketPath, fixture.scope)
  const client = connectAcpClient(transport, { onUpdate() {}, async onPermission() { return { outcome: 'cancelled' } } })
  try {
    await client.initialize()
    const { sessionId } = await client.newSession(fixture.scope.cwd)
    if (!('usageSource' in transport)) throw new Error('usage transport unavailable')
    const sample = transport.usageSource.begin(randomUUID(), sessionId, 'new')
    const prompt = client.prompt(sessionId, [{ type: 'text', text: 'Test the usage acknowledgement' }]).catch(() => undefined)
    await expect.poll(fixture.reached, poll).toBe(true)
    const home = await fixture.home
    {
      using generations = seedGeneration(home, sessionId)
      const secret = 'relay-only-' + randomUUID()
      generations.add(0, 'socket-model', 6, 2, 1, secret)
      if (disconnect) transport.stdin.destroy()
      else {
        await fixture.release()
        expect(await prompt).toMatchObject({ stopReason: 'end_turn' })
        const window = await sample.collect(true)
        expect(window).toEqual({ capture: 'read', rows: [{ rowid: 0, model: 'socket-model', inputMiss: 6, cacheRead: 2, output: 1, bad: false }] })
        expect(JSON.stringify(window)).not.toContain(secret)
        expect(JSON.stringify(window)).not.toContain(home)
        await transport.stop()
      }
      await fixture.removed
    }
    expect(await exists(home)).toBe(false)
    expect(await fixture.beforeRemove).toEqual([])
  } finally {
    client.close()
    await transport.stop()
    await fixture.close()
  }
}, 15000)

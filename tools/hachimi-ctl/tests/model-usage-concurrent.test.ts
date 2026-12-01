import { randomUUID } from 'node:crypto'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AgyAcpExecutor } from '../../../apps/server/src/acp/agy-acp-executor.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { beginModelUsage, finishModelUsage } from '../../../apps/server/src/db/model-usage.ts'
import { seedGeneration } from '../../../apps/server/tests/support/usage-generation.ts'
import { createIsolation } from '../src/isolated-process.ts'
import { chunk, gate } from './support/workbench.ts'

it('keeps concurrent sessions, cumulative usage and a cancelled session separate on one hot Worker', async () => {
  const isolation = await createIsolation()
  const scenarioPath = join(isolation.root, 'scenario.json')
  const dumpPath = join(isolation.root, 'dump.json')
  const first = randomUUID()
  const second = randomUUID()
  using db = openDatabase(isolation.database)
  await writeFile(scenarioPath, JSON.stringify({
    steps: [],
    variants: [first, second].map((id, index) => ({
      startsWith: id,
      steps: [
        { type: 'update', update: { sessionUpdate: 'usage_update', size: 1000, used: 20, inputTokens: 200 + index } },
        gate(id), chunk('complete'),
      ],
    })),
  }))
  const executor = new AgyAcpExecutor({
    executable: isolation.executable, cwd: isolation.workspace, args: ['acp', '--sandbox'], environment: isolation.environment,
    fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
    usageSink: {
      begin(attempt) { beginModelUsage(db, attempt) },
      finish(attempt, capture) { finishModelUsage(db, attempt, capture) },
    },
  }, () => {}, () => {})
  const abort = new AbortController()
  const run = (text: string, signal: AbortSignal) => executor.execute({
    usage: { role: 'worker', origin: 'legacy_turn' }, sessionId: randomUUID(), text, signal,
    isolated: true, onUpdate() {}, async onPermission() { return { outcome: 'cancelled' } },
  })
  try {
    const a = run(first, abort.signal)
    const b = run(second, AbortSignal.timeout(7000))
    for (const id of [first, second]) {
      await expect.poll(() => access(join(isolation.gateDir, id + '.reached')).then(() => true, () => false), { timeout: 6000 })
        .toBe(true)
    }
    const frames = (await readFile(dumpPath + '.prompts', 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { pid: number; sessionId: string })
    expect(new Set(frames.map(({ pid }) => pid)).size).toBe(1)
    expect(new Set(frames.map(({ sessionId }) => sessionId)).size).toBe(2)
    using firstGen = seedGeneration(isolation.environment.HOME, frames[0]!.sessionId)
    using secondGen = seedGeneration(isolation.environment.HOME, frames[1]!.sessionId)
    firstGen.add(0, 'first-model', 10, 3, 1, randomUUID())
    secondGen.add(0, 'second-model', 20, 5, 2, randomUUID())
    abort.abort()
    expect(await a).toBe('cancelled')
    expect(db.prepare("SELECT count(*) AS count FROM usage_attempts WHERE outcome='pending'").get()?.count).toBe(1)
    await writeFile(join(isolation.gateDir, second + '.release'), '')
    expect(await b).toBe('completed')
    expect(db.prepare('SELECT count(DISTINCT process_id) AS count FROM usage_attempts').get()?.count).toBe(1)
    expect(db.prepare('SELECT outcome,acp_input,expected_calls FROM usage_attempts ORDER BY acp_input').all()).toEqual([
      { outcome: 'cancelled', acp_input: 200, expected_calls: 1 },
      { outcome: 'completed', acp_input: 201, expected_calls: 1 },
    ])
    expect(db.prepare('SELECT gen_rowid,model,cache_read FROM usage_calls ORDER BY model').all()).toEqual([
      { gen_rowid: 0, model: 'first-model', cache_read: 3 }, { gen_rowid: 0, model: 'second-model', cache_read: 5 },
    ])
  } finally {
    await executor.close()
    await isolation.cleanup()
  }
}, 15000)

import { strict as assert } from 'node:assert'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  bootstrapPrimary, claimTask, commitPendingMemory, createPrimaryRouter, createVaultStore,
  distillPendingMemory, initializePrimary, openDatabase, projectDirectories, readMemory,
  readPendingMemory, readRecall,
} from '@hachimi/server/evals'
import type { AmbientInference } from '@hachimi/server/evals'
import { routerSeedMemory, routerSeedMemoryFullTextBytes } from '../../../../../apps/server/src/router-seed-memory.ts'
import type { ExtractCase, MemoryCategory } from '../../contracts/targets.ts'
import { memoryL1Schema, scoreMemoryL1 } from '../../core/l1-memory.ts'
import type { MemoryL1Dataset, MemoryToExtractObs, OverflowRecallObs, RevisionObs } from '../../core/l1-memory.ts'
import { createAgyRuntime } from './agy-runtime.ts'
import { extract as runExtractAdapter } from './ambient-adapter.ts'
import { admit, routerServices } from './router-adapter.ts'

const datasetPath = fileURLToPath(new URL('../../../datasets/l1/memory-l1.json', import.meta.url))
const now = Date.parse('2026-11-24T12:00:00Z')
const provenance = { kind: 'original' as const, family: 'l1-memory', source: 'l1-memory', adaptation: 'stateful' }

export async function loadMemoryL1Dataset(): Promise<MemoryL1Dataset> {
  return memoryL1Schema.parse(JSON.parse(await readFile(datasetPath, 'utf8')))
}

type Db = ReturnType<typeof openDatabase>
type RouterModel = NonNullable<Parameters<typeof createPrimaryRouter>[1]>
type RouterHooks = Parameters<typeof createPrimaryRouter>[2]

function seedMemoryRows(db: Db, items: readonly { id: string; category: MemoryCategory; factKey: string; content: string }[], atMs: number) {
  const insert = db.prepare(`
    INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, retired_revision, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, 'active', 1, NULL, ?, ?)
  `)
  for (const item of items) {
    insert.run(item.id, item.category, item.factKey, item.content, atMs, atMs)
  }
}

function nextSeq(db: Db, sessionId: string) {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE session_id = ?').get(sessionId) as { seq: number }
  return row.seq + 1
}

async function askColdRouter(
  deps: {
    directory: string
    model: RouterModel
    coord?: RouterHooks['coord']
    verifier?: RouterHooks['verifier']
  },
  activeItems: readonly { id: string; category: MemoryCategory; factKey: string; content: string }[],
  question: string,
) {
  const root = await mkdtemp(join(deps.directory, 'l1-mem-cold-'))
  const shutdown = new AbortController()
  try {
    using db = openDatabase(join(root, 'cold.sqlite'))
    const runEpoch = randomUUID()
    const primary = initializePrimary(db, Date.now())
    seedMemoryRows(db, activeItems, now - 10_000)
    const keys = join(root, 'vault.keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'eval', keys: { eval: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(root, keys)
    vault.assertReady()
    const { events, steering, permissions, attachments } = routerServices(db, primary, root, shutdown.signal, runEpoch)
    let calledRecallContext = false
    const observe = (tool: Parameters<RouterModel>[0]['tool']): typeof tool => async (call) => {
      if (call && typeof call === 'object' && 'name' in call && call.name === 'recall_context') calledRecallContext = true
      return tool(call)
    }
    const coord = deps.coord && {
      ...deps.coord,
      issue(task: Parameters<NonNullable<RouterHooks['coord']>['issue']>[0], sig: AbortSignal, live: () => boolean, tool: Parameters<RouterModel>[0]['tool'], disconnected: () => void) {
        return deps.coord!.issue(task, sig, live, observe(tool), disconnected)
      },
    }
    const wrappedModel: RouterModel = (args) => deps.model({
      ...args,
      tool: coord ? args.tool : observe(args.tool),
      ...(args.turnLease && { turnLease: { ...args.turnLease, tool: coord ? args.turnLease.tool : observe(args.turnLease.tool) } }),
    })
    try {
      const router = createPrimaryRouter(db, wrappedModel, {
        events, steering, attachments, coord, verifier: deps.verifier,
        workerEnabled: true, publish: () => {}, timeline: () => {}, settled: () => {},
        recall: (scope, query) => {
          calledRecallContext = true
          return readRecall(db, vault, scope, query)
        },
        threads: {
          workerEnabled: true, desktopEnabled: false, directory: projectDirectories([root], [keys, join(root, 'cold.sqlite')]).directory,
          publish: () => {}, created: () => {},
        },
      })
      const admitted = admit(db, primary, question, false, undefined, runEpoch)
      const task = claimTask(db, primary, 'router', runEpoch, admitted.message.createdAtMs + 1001)
      assert.ok(task && task.id === admitted.turn.id)
      await router.execute(task, shutdown.signal)
      const tail = bootstrapPrimary(db, primary, runEpoch, 100, 100, Date.now(), true).tailMessages
      const reply = tail.filter((m) => m.turnId === task.id && m.role === 'assistant').map((m) => m.text).join('\n').trim()
      return { reply, calledRecallContext }
    } finally {
      permissions.close()
    }
  } finally {
    shutdown.abort()
    await rm(root, { recursive: true, force: true })
  }
}

async function runRevisionChain(
  deps: {
    directory: string
    channel: AmbientInference
    model: RouterModel
    coord?: RouterHooks['coord']
    verifier?: RouterHooks['verifier']
  },
  chain: MemoryL1Dataset['revisionChains'][number],
): Promise<RevisionObs> {
  const root = await mkdtemp(join(deps.directory, 'l1-mem-rev-'))
  const controller = new AbortController()
  try {
    const keys = join(root, 'vault.keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'eval', keys: { eval: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(root, keys)
    vault.assertReady()
    using db = openDatabase(':memory:')
    const runEpoch = randomUUID()
    const primary = initializePrimary(db, now)
    let time = now
    for (const turn of chain.turns) {
      if (turn.adjacentAssistantText) {
        db.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), primary, nextSeq(db, primary), 'assistant', turn.adjacentAssistantText, time)
        time += 1000
      }
      admit(db, primary, turn.userText, false, undefined, runEpoch)
      const snapshot = readPendingMemory(db)
      assert.ok(snapshot, 'Pending memory snapshot missing on turn')
      const ops = await distillPendingMemory(snapshot, {
        channel: deps.channel, vault, shutdown: controller.signal,
      })
      commitPendingMemory(db, snapshot, ops, time + 500)
      time += 5000
    }
    const activeAfter = readMemory(db).items.map(({ id, category, factKey, content }) => ({ id, category, factKey, content }))
    const { reply } = await askColdRouter(deps, activeAfter, chain.coldQuestion)
    return { id: chain.id, activeAfter, coldReply: reply }
  } catch (error) {
    return { id: chain.id, activeAfter: [], coldReply: '', failureKind: error instanceof Error ? error.message : 'failed' }
  } finally {
    controller.abort()
    await rm(root, { recursive: true, force: true })
  }
}

function buildOverflowFiller() {
  const items: { id: string; category: MemoryCategory; factKey: string; content: string }[] = []
  let bytes = 0
  let idx = 0
  while (bytes < routerSeedMemoryFullTextBytes) {
    const content = `背景偏好条目 #${idx}：日常文档整理采用标准段落结构，保持术语一致并附带日期戳记，当前归档分区编号为 ARCH-${String(idx).padStart(4, '0')}，仅用于冷启动正文配额填充测试。`
    items.push({ id: `filler-${idx}`, category: 'preference', factKey: `aa_filler_${String(idx).padStart(3, '0')}`, content })
    bytes += Buffer.byteLength(content)
    idx++
  }
  // Add small padding items so remaining budget after higher-priority items is < 10 bytes.
  for (let p = 0; p < 30; p++) {
    items.push({ id: `pad-${p}`, category: 'preference', factKey: `az_pad_${String(p).padStart(2, '0')}`, content: '填充短项01' })
  }
  return items
}

async function runOverflowRecallCase(
  deps: {
    directory: string
    model: RouterModel
    coord?: RouterHooks['coord']
    verifier?: RouterHooks['verifier']
  },
  sample: MemoryL1Dataset['overflowRecallCases'][number],
): Promise<OverflowRecallObs> {
  const filler = buildOverflowFiller()
  const target = { id: 'target-' + sample.id, ...sample.target }
  const allItems = [...filler, target]
  const packed = routerSeedMemory(allItems)
  const inInlineBody = packed.memory.some((m) => m.factKey === target.factKey)
  const inIndex = packed.memoryIndex.some((m) => m.factKey === target.factKey)
  const keyLeaksAnswer = target.factKey.toLowerCase().includes(sample.answerToken.toLowerCase())
  assert.equal(inInlineBody, false, sample.id + ' target must overflow 12 KiB inline body')
  assert.equal(inIndex, true, sample.id + ' target must appear in index')
  assert.equal(keyLeaksAnswer, false, sample.id + ' factKey must not leak answer')

  try {
    const { reply, calledRecallContext } = await askColdRouter(deps, allItems, sample.question)
    return { id: sample.id, inInlineBody, inIndex, keyLeaksAnswer, calledRecallContext, reply }
  } catch (error) {
    return {
      id: sample.id, inInlineBody, inIndex, keyLeaksAnswer, calledRecallContext: false, reply: '',
      failureKind: error instanceof Error ? error.message : 'failed',
    }
  }
}

async function runMemoryToExtractChain(
  deps: { directory: string; channel: AmbientInference },
  chain: MemoryL1Dataset['memoryToExtractChains'][number],
): Promise<MemoryToExtractObs> {
  const root = await mkdtemp(join(deps.directory, 'l1-m2e-'))
  const controller = new AbortController()
  try {
    const sample: ExtractCase = {
      suite: 'ambient-extract', caseId: chain.chainId, provenance, origins: ['synthetic'],
      input: { records: [chain.record], topology: 'same-batch', mode: 'live' },
      gold: { clusters: [], topics: [] },
    }
    const baseline = await runExtractAdapter(deps.channel, sample, [])

    const keys = join(root, 'vault.keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'eval', keys: { eval: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(root, keys)
    vault.assertReady()
    using db = openDatabase(':memory:')
    const runEpoch = randomUUID()
    const primary = initializePrimary(db, now)
    admit(db, primary, chain.suppressTurn, false, undefined, runEpoch)
    const snapshot = readPendingMemory(db)
    assert.ok(snapshot)
    const ops = await distillPendingMemory(snapshot, { channel: deps.channel, vault, shutdown: controller.signal })
    commitPendingMemory(db, snapshot, ops, now + 500)
    const active = readMemory(db).items.map(({ category, factKey, content }) => ({ category, factKey, content }))

    const suppressed = await runExtractAdapter(deps.channel, sample, active)
    return {
      chainId: chain.chainId,
      baselineWatchCount: baseline.clusters.length,
      suppressedMemoryActive: active,
      suppressedWatchCount: suppressed.clusters.length,
    }
  } catch (error) {
    return {
      chainId: chain.chainId, baselineWatchCount: 0, suppressedMemoryActive: [], suppressedWatchCount: 0,
      failureKind: error instanceof Error ? error.message : 'failed',
    }
  } finally {
    controller.abort()
    await rm(root, { recursive: true, force: true })
  }
}

export async function runMemoryL1(
  deps: {
    directory: string
    channel: AmbientInference
    model: RouterModel
    coord?: RouterHooks['coord']
    verifier?: RouterHooks['verifier']
  },
  dataset?: MemoryL1Dataset,
) {
  const data = dataset ?? await loadMemoryL1Dataset()
  const revisions = new Map<string, RevisionObs>()
  for (const chain of data.revisionChains) revisions.set(chain.id, await runRevisionChain(deps, chain))

  const overflow = new Map<string, OverflowRecallObs>()
  for (const sample of data.overflowRecallCases) overflow.set(sample.id, await runOverflowRecallCase(deps, sample))

  const chains = new Map<string, MemoryToExtractObs>()
  for (const chain of data.memoryToExtractChains) chains.set(chain.chainId, await runMemoryToExtractChain(deps, chain))

  return { datasetVersion: data.version, ...scoreMemoryL1(data, { revisions, overflow, chains }) }
}

async function main() {
  const runtime = await createAgyRuntime()
  try {
    const report = await runMemoryL1({
      directory: runtime.directory,
      channel: runtime.router.microChannel,
      model: runtime.router.model,
      coord: runtime.router.coord,
      verifier: runtime.router.verifier,
    })
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await runtime.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

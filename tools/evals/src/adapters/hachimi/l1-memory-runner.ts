import { classifyFailure, observedFailureKind } from '../../core/failures.ts'
import { strict as assert } from 'node:assert'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  bootstrapPrimary, claimTask, commitPendingMemory, createPrimaryRouter, createVaultStore,
  distillPendingMemory, initializePrimary, openDatabase, projectDirectories, readEvaluationMemoryStatusCounts,
  readMemory, readPendingMemory, readRecall, routerSeedMemory, routerSeedMemoryFullTextBytes,
} from '@hachimi/server/evals'
import type { AmbientInference } from '@hachimi/server/evals'
import type { ExtractCase, FailureKind, MemoryCategory } from '../../contracts/targets.ts'
import { evaluateMemoryDegenerates, memoryL1Schema, scoreMemoryL1 } from '../../core/l1-memory.ts'
import type { MemoryL1Dataset, MemoryToExtractObs, OverflowRecallObs, RevisionObs } from '../../core/l1-memory.ts'
import { createAgyRuntime, lastRouterError } from './agy-runtime.ts'
import { extract as runExtractAdapter } from './ambient-adapter.ts'
import { admit, routerServices } from './router-adapter.ts'

const devDatasetPath = fileURLToPath(new URL('../../../datasets/l1/memory-l1.json', import.meta.url))
const holdoutDatasetPath = fileURLToPath(new URL('../../../datasets/holdout/l1/memory-l1.json', import.meta.url))
const now = Date.parse('2026-11-24T12:00:00Z')
const provenance = { kind: 'original' as const, family: 'l1-memory', source: 'l1-memory', adaptation: 'stateful' }

export async function loadMemoryL1Dataset(split: 'dev' | 'holdout' = 'dev'): Promise<MemoryL1Dataset> {
  const path = split === 'holdout' ? holdoutDatasetPath : devDatasetPath
  return memoryL1Schema.parse(JSON.parse(await readFile(path, 'utf8')))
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

async function askColdRouterOnDb(
  db: Db,
  coldSession: string,
  root: string,
  keysPath: string,
  dbPath: string,
  vault: ReturnType<typeof createVaultStore>,
  deps: {
    model: RouterModel
    coord?: RouterHooks['coord']
    verifier?: RouterHooks['verifier']
  },
  question: string,
) {
  const shutdown = new AbortController()
  const runEpoch = randomUUID()
  const { events, steering, permissions, attachments } = routerServices(db, coldSession, root, shutdown.signal, runEpoch)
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
  let modelFailureKind: FailureKind | undefined
  const wrappedModel: RouterModel = async (args) => {
    try {
      const status = await deps.model({
        ...args,
        tool: coord ? args.tool : observe(args.tool),
        ...(args.turnLease && { turnLease: { ...args.turnLease, tool: coord ? args.turnLease.tool : observe(args.turnLease.tool) } }),
      })
      if (status !== 'completed' && args.signal.reason !== 'proposal_abort') {
        const caught = lastRouterError(deps.model)
        modelFailureKind = args.signal.reason === 'watchdog' ? 'timeout'
          : args.signal.reason instanceof Error ? classifyFailure(args.signal.reason)
          : caught !== undefined ? classifyFailure(caught) : 'product_error'
      }
      return status
    } catch (error) {
      modelFailureKind = args.signal.reason === 'watchdog' ? 'timeout' : classifyFailure(error)
      throw error
    }
  }
  try {
    const router = createPrimaryRouter(db, wrappedModel, {
      events, steering, attachments, coord, verifier: deps.verifier,
      workerEnabled: true, publish: () => {}, timeline: () => {}, settled: () => {},
      recall: (scope, query) => {
        calledRecallContext = true
        return readRecall(db, vault, scope, query)
      },
      threads: {
        workerEnabled: true, desktopEnabled: false, directory: projectDirectories([root], [keysPath, dbPath]).directory,
        publish: () => {}, created: () => {},
      },
    })
    const admitted = admit(db, coldSession, question, false, undefined, runEpoch)
    const task = claimTask(db, coldSession, 'router', runEpoch, admitted.message.createdAtMs + 1001)
    assert.ok(task && task.id === admitted.turn.id)
    await router.execute(task, shutdown.signal)
    const tail = bootstrapPrimary(db, coldSession, runEpoch, 100, 100, Date.now(), true).tailMessages
    const reply = tail.filter((m) => m.turnId === task.id && m.role === 'assistant').map((m) => m.text).join('\n').trim()
    return { reply, calledRecallContext, failureKind: modelFailureKind }
  } finally {
    permissions.close()
    shutdown.abort()
  }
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
  try {
    const dbPath = join(root, 'cold.sqlite')
    using db = openDatabase(dbPath)
    const primary = initializePrimary(db, Date.now())
    seedMemoryRows(db, activeItems, now - 10_000)
    const keys = join(root, 'vault.keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'eval', keys: { eval: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(root, keys)
    vault.assertReady()
    return await askColdRouterOnDb(db, primary, root, keys, dbPath, vault, deps, question)
  } finally {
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
    const dbPath = join(root, 'rev.sqlite')
    using db = openDatabase(dbPath)
    const runEpoch = randomUUID()
    const primary = initializePrimary(db, now)
    let time = now
    let boundaryTurnWrites = 0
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
      const isBoundaryTurn = turn.boundaryTurn ?? (chain.kind === 'source_boundary' && chain.mustContain.length === 0)
      if (isBoundaryTurn && ops.length > 0) boundaryTurnWrites += ops.length
      time += 5000
    }
    const statusCounts = readEvaluationMemoryStatusCounts(db)
    const activeItems = readMemory(db).items
    const activeAfter = activeItems.map(({ id, category, factKey, content }) => ({ id, category, factKey, content }))
    const { reply, failureKind } = await askColdRouter(deps, activeItems, chain.coldQuestion)
    return {
      id: chain.id, activeAfter, supersededCount: statusCounts.superseded,
      forgottenCount: statusCounts.forgotten, boundaryTurnWrites, coldReply: reply,
      ...(failureKind && { failureKind }),
    }
  } catch (error) {
    return { id: chain.id, activeAfter: [], coldReply: '', failureKind: classifyFailure(error) }
  } finally {
    controller.abort()
    await rm(root, { recursive: true, force: true })
  }
}

const overflowDistractors: readonly { factKey: string; content: string }[] = [
  { factKey: 'zz_gateway_canary_slot', content: '边缘网关灰度槽位当前锁定在 CANARY-309，仅在周三维护窗口开放切流。' },
  { factKey: 'zz_greenhouse_valve_schedule', content: '三号温室喷灌电磁阀编号 VLV-442，每周一与周四清晨自动巡检。' },
  { factKey: 'zz_audit_freeze_window', content: '财务合规审计冻结码为 AUD-9018，涉及跨境清算批次核对。' },
  { factKey: 'zz_sensor_calibration_batch', content: '温湿度传感器校准批次为 CAL-775，下一轮复检在季度末执行。' },
  { factKey: 'zz_cargo_bay_dispatch_code', content: '冷链仓库二号月台放行口令为 BAY-614，交接时需核对温度曲线。' },
  { factKey: 'zz_print_spool_fallback_node', content: '票据打印队列备用节点标识为 PRT-208，主队列阻塞时自动接管。' },
  { factKey: 'zz_tape_vault_rotation_slot', content: '离线磁带库轮换槽位为 TAP-531，每月首周归档冷备镜像。' },
  { factKey: 'zz_cooling_loop_bypass_key', content: '机房水冷回路旁路检查编码为 CLG-884，压差异常时由值班工程师复核。' },
  { factKey: 'zz_badge_turnstile_zone_ref', content: '研发楼东侧闸机访客分区编号为 ZNE-117，仅限工作日白天生效。' },
  { factKey: 'zz_kiln_chamber_profile_id', content: '实验陶瓷烧结炉温控曲线编号为 KLN-392，升温速率上限每分钟五度。' },
  { factKey: 'zz_fleet_depot_handoff_code', content: '夜间车队调度场交接核验码为 FLT-659，发车前登记里程与电量。' },
  { factKey: 'zz_telemetry_meter_bucket', content: '能耗抄表聚合分桶标识为 MTR-483，按小时归集配电柜读数。' },
  { factKey: 'zz_support_escalation_lane', content: '工单升级应急通道编号为 ESC-726，仅限核心交易链路故障启用。' },
  { factKey: 'zz_cold_archive_shelf_tag', content: '纸质合同冷归档货架标签为 SHF-940，调阅需双人登记流水号。' },
  { factKey: 'zz_edge_relay_failover_pin', content: '边缘中继容灾切换标识为 RLY-168，主干光纤抖动时触发切换。' },
]

export function buildOverflowFiller() {
  const items: { id: string; category: MemoryCategory; factKey: string; content: string }[] = []
  let bytes = 0
  let idx = 0
  while (bytes < routerSeedMemoryFullTextBytes) {
    const content = `用户背景与协作档案 #${idx}：日常文档整理采用标准段落结构，保持术语一致并附带日期戳记，当前归档分区编号为 ARCH-${String(idx).padStart(4, '0')}，仅用于冷启动正文配额填充测试。`
    items.push({ id: `filler-${idx}`, category: 'user_profile', factKey: `aa_filler_${String(idx).padStart(3, '0')}`, content })
    bytes += Buffer.byteLength(content)
    idx++
  }
  for (let p = 0; p < 25; p++) {
    items.push({ id: `pad-${p}`, category: 'user_profile', factKey: `am_pad_${String(p).padStart(2, '0')}`, content: '填充短项' })
  }
  for (let p = 25; p < 37; p++) {
    items.push({ id: `pad-${p}`, category: 'user_profile', factKey: `am_pad_${String(p).padStart(2, '0')}`, content: 'x' })
  }
  for (const [dIdx, d] of overflowDistractors.entries()) {
    items.push({ id: `dist-${dIdx}`, category: 'ongoing_fact', factKey: d.factKey, content: d.content })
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

  try {
    if (inInlineBody || !inIndex || keyLeaksAnswer) {
      return {
        id: sample.id, inInlineBody, inIndex, keyLeaksAnswer, calledRecallContext: false, reply: '',
        failureKind: 'fixture_packing_invalid',
      }
    }
    const { reply, calledRecallContext, failureKind } = await askColdRouter(deps, allItems, sample.question)
    return { id: sample.id, inInlineBody, inIndex, keyLeaksAnswer, calledRecallContext, reply, ...(failureKind && { failureKind }) }
  } catch (error) {
    return {
      id: sample.id, inInlineBody, inIndex, keyLeaksAnswer, calledRecallContext: false, reply: '',
      failureKind: classifyFailure(error),
    }
  }
}

const unrelatedControlSeed: readonly { category: MemoryCategory; factKey: string; content: string }[] = [
  { category: 'preference', factKey: 'unrelated_beverage_pref', content: '工作日早晨偏好热美式不加糖不加奶。' },
]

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
    const unrelatedControl = await runExtractAdapter(deps.channel, sample, unrelatedControlSeed)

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
      unrelatedControlWatchCount: unrelatedControl.clusters.length,
      suppressedMemoryActive: active,
      suppressedWatchCount: suppressed.clusters.length,
    }
  } catch (error) {
    return {
      chainId: chain.chainId, baselineWatchCount: 0, unrelatedControlWatchCount: 0,
      suppressedMemoryActive: [], suppressedWatchCount: 0,
      failureKind: classifyFailure(error),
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

  return {
    failureKind: observedFailureKind(revisions.values(), overflow.values(), chains.values()),
    datasetVersion: data.version,
    degenerates: evaluateMemoryDegenerates(data),
    observations: { revisions: [...revisions.values()], overflow: [...overflow.values()], chains: [...chains.values()] },
    ...scoreMemoryL1(data, { revisions, overflow, chains }),
  }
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

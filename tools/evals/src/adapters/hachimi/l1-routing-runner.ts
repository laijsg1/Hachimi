import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  AdaptiveModelRouter, claimTask, completeTask, createPrimaryWorker, initializePrimary,
  openDatabase, readEvaluationAttempts, readSessionConfig, saveSessionConfig,
} from '@hachimi/server/evals'
import type { Arm } from '../../contracts/targets.ts'
import { routingL1Schema, scoreRoutingL1 } from '../../core/l1-routing.ts'
import type { ArmName, RoutingArmObs, RoutingL1Dataset } from '../../core/l1-routing.ts'
import { createAgyRuntime, observeWorker } from './agy-runtime.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { admit, routerServices } from './router-adapter.ts'

const datasetPath = fileURLToPath(new URL('../../../datasets/l1/routing-l1.json', import.meta.url))
const fastArm: Arm = { model: 'gemini-4-hydrogen', thought: 'low' }
const strongArm: Arm = { model: 'gemini-4-neon', thought: 'medium' }

export async function loadRoutingL1Dataset(): Promise<RoutingL1Dataset> {
  return routingL1Schema.parse(JSON.parse(await readFile(datasetPath, 'utf8')))
}

async function runSingleArm(runtime: AgyRuntime, caseId: string, prompt: string, arm: ArmName): Promise<RoutingArmObs> {
  using db = openDatabase(':memory:')
  const runEpoch = randomUUID()
  const primary = initializePrimary(db, Date.now())
  const offset = runtime.telemetry.length
  const signal = AbortSignal.timeout(120_000)
  const start = performance.now()
  if (arm === 'auto') {
    saveSessionConfig(db, { ...readSessionConfig(db), routingMode: 'auto' })
  } else {
    const target = arm === 'fast' ? fastArm : strongArm
    saveSessionConfig(db, { ...readSessionConfig(db), routingMode: 'pinned', model: target.model, thoughtLevel: target.thought })
  }
  admit(db, primary, prompt, true, undefined, runEpoch)
  const task = claimTask(db, primary, 'worker', runEpoch, Date.now())
  assert.ok(task && task.sessionId === primary)
  const engine = observeWorker(runtime)
  const { events, permissions, attachments } = routerServices(db, primary, runtime.directory, signal, runEpoch)
  try {
    const worker = createPrimaryWorker({
      db, executor: engine, events, permissions, attachments, workspace: runtime.workspace, fake: false, scopedReports: true,
      desktopAutomationEnabled: false,
      modelRouter: new AdaptiveModelRouter(db),
      routingChannel: runtime.router.microChannel,
    })
    const result = await worker.execute(task, signal, { drained: true })
    const elapsedMs = performance.now() - start
    const observed = runtime.telemetry.slice(offset)
    const negotiated = observed.find(({ model }) => model !== null)
    const rows = readEvaluationAttempts(db, task.id)
    const actualModel = negotiated?.model ?? (typeof rows[0]?.model_id === 'string' ? rows[0].model_id : null)
    const actualThought = negotiated?.thoughtLevel ?? (typeof rows[0]?.thought_level === 'string' ? rows[0].thought_level : null)
    const requested = arm === 'fast' ? fastArm : arm === 'strong' ? strongArm : null
    const confirmed = Boolean(
      rows.length === 1 && actualModel && Boolean(negotiated?.providerVersion)
      && (!requested || (actualModel === requested.model && actualThought === requested.thought)),
    )
    const reply = 'reply' in result ? result.reply : undefined
    assert.ok(completeTask(db, task, result.status, Date.now(), result.failureReason ?? null, reply))
    return {
      caseId, arm, confirmed, actualModel, actualThought,
      answer: confirmed ? reply?.text ?? null : null,
      elapsedMs,
      status: !confirmed ? 'missing' : result.status === 'completed' ? 'completed' : 'failed',
    }
  } finally {
    permissions.close()
  }
}

export async function runRoutingL1(runtime: AgyRuntime, dataset?: RoutingL1Dataset) {
  const data = dataset ?? await loadRoutingL1Dataset()
  const observations: RoutingArmObs[] = []
  const orders: readonly (readonly ArmName[])[] = [
    ['fast', 'strong', 'auto'],
    ['strong', 'auto', 'fast'],
    ['auto', 'fast', 'strong'],
  ]
  for (const [idx, task] of data.tasks.entries()) {
    const order = orders[idx % orders.length]!
    for (const arm of order) {
      observations.push(await runSingleArm(runtime, task.caseId, task.prompt, arm))
    }
  }
  return { datasetVersion: data.version, ...scoreRoutingL1(data, observations) }
}

async function main() {
  const runtime = await createAgyRuntime()
  try {
    const report = await runRoutingL1(runtime)
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await runtime.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

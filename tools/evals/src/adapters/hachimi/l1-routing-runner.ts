import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  AdaptiveModelRouter, claimTask, completeTask, createPrimaryRouter, createPrimaryWorker,
  createTaskThreadInTransaction, initializePrimary, maxPromptBytes,
  openDatabase, projectDirectories, readEvaluationAttempts, readSessionConfig,
  saveSessionConfig, transaction,
} from '@hachimi/server/evals'
import { classifyFailure, isProviderEnvironmentStatus, observedFailureKind } from '../../core/failures.ts'
import type { Arm, FailureKind } from '../../contracts/targets.ts'
import type { Telemetry } from '../../contracts/types.ts'
import { evaluateRoutingDegenerates, isEvalEscalatedArm, routingL1Schema, scoreRoutingL1 } from '../../core/l1-routing.ts'
import type { ArmName, RoutingArmObs, RoutingL1Dataset } from '../../core/l1-routing.ts'
import { readGuardedJsonFile } from '../../core/holdout-isolation.ts'
import { createAgyRuntime, observeWorker } from './agy-runtime.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { admit, routerServices } from './router-adapter.ts'

const devDatasetPath = fileURLToPath(new URL('../../../datasets/l1/routing-l1.json', import.meta.url))
const holdoutDatasetPath = fileURLToPath(new URL('../../../datasets/holdout/l1/routing-l1.json', import.meta.url))
const fastArm: Arm = { model: 'gemini-4-hydrogen', thought: 'low' }
const strongArm: Arm = { model: 'gemini-4-neon', thought: 'medium' }

export type RoutingEntryMode = 'thread_auto' | 'router_dispatch'

export async function loadRoutingL1Dataset(split: 'dev' | 'holdout' = 'dev', datasetRoot?: string): Promise<RoutingL1Dataset> {
  const path = datasetRoot
    ? join(datasetRoot, split === 'holdout' ? 'holdout/l1' : 'l1', 'routing-l1.json')
    : split === 'holdout' ? holdoutDatasetPath : devDatasetPath
  return routingL1Schema.parse(await readGuardedJsonFile(split, path))
}

export function resolveRoutingArmTelemetry(
  observed: readonly Telemetry[],
  rows: readonly Record<string, unknown>[],
  arm: ArmName,
  _entry: RoutingEntryMode = 'thread_auto',
) {
  const classifierObs = observed.filter(({ mode }) => mode === 'zero_tool')
  const routingClassifierCalled = classifierObs.length >= 1
  const negotiated = observed.find(({ mode, model }) => mode === 'worker' && model !== null)
  const recordedModel = typeof rows[0]?.model_id === 'string' ? rows[0].model_id : null
  const recordedThought = typeof rows[0]?.thought_level === 'string' ? rows[0].thought_level : null
  const actualModel = negotiated?.model ?? recordedModel
  const actualThought = negotiated?.thoughtLevel ?? recordedThought
  const requested = arm === 'fast' ? fastArm : arm === 'strong' ? strongArm : null
  const ledgerConsistent = Boolean(recordedModel && actualModel === recordedModel && actualThought === recordedThought)
  const confirmed = Boolean(
    rows.length === 1 && actualModel && ledgerConsistent && Boolean(negotiated?.providerVersion)
    && (!requested || (actualModel === requested.model && actualThought === requested.thought)),
  )
  const isStrongModel = Boolean(actualModel && actualModel !== 'gemini-4-hydrogen')
  const isStrongArm = isEvalEscalatedArm(actualModel, actualThought)
  return {
    classifierCount: classifierObs.length,
    routingClassifierCalled,
    actualModel,
    actualThought,
    ledgerConsistent,
    confirmed,
    isStrongModel,
    isStrongArm,
  }
}

type RoutingAttempt = RoutingArmObs & { failureKind?: FailureKind }
type CachedCapabilityRow = {
  provider_version: string
  model_id: string
  thought_options: string | null
  multimodal: number | null
  desktop: number | null
}
const capabilityCache = new WeakMap<AgyRuntime, Map<string, CachedCapabilityRow>>()

function restoreCapabilities(db: ReturnType<typeof openDatabase>, runtime: AgyRuntime) {
  const cached = capabilityCache.get(runtime)
  if (!cached?.size) return
  const stmt = db.prepare(`
    INSERT INTO model_capabilities (provider_version, model_id, thought_options, multimodal, desktop)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider_version, model_id) DO UPDATE SET
      thought_options = excluded.thought_options, multimodal = excluded.multimodal, desktop = excluded.desktop
  `)
  for (const row of cached.values()) {
    stmt.run(row.provider_version, row.model_id, row.thought_options, row.multimodal, row.desktop)
  }
}

function captureCapabilities(db: ReturnType<typeof openDatabase>, runtime: AgyRuntime) {
  const rows = db.prepare(
    'SELECT provider_version, model_id, thought_options, multimodal, desktop FROM model_capabilities',
  ).all() as CachedCapabilityRow[]
  if (!rows.length) return
  let map = capabilityCache.get(runtime)
  if (!map) {
    map = new Map()
    capabilityCache.set(runtime, map)
  }
  for (const row of rows) map.set(`${row.provider_version}:${row.model_id}`, row)
}

async function runSingleArm(
  runtime: AgyRuntime,
  caseId: string,
  prompt: string,
  arm: ArmName,
  entry: RoutingEntryMode = 'thread_auto',
): Promise<RoutingAttempt> {
  using db = openDatabase(':memory:')
  const runEpoch = randomUUID()
  const primary = initializePrimary(db, Date.now())
  const offset = runtime.telemetry.length
  const signal = AbortSignal.timeout(120_000)
  const start = performance.now()
  const { events, steering, permissions, attachments } = routerServices(db, primary, runtime.directory, signal, runEpoch)
  try {
    if (arm === 'auto') {
      saveSessionConfig(db, { ...readSessionConfig(db), routingMode: 'auto' })
      if (entry === 'router_dispatch') {
        const admitted = admit(db, primary, prompt, false, undefined, runEpoch)
        const routerTask = claimTask(db, primary, 'router', runEpoch, admitted.message.createdAtMs + 1001)
        assert.ok(routerTask && routerTask.id === admitted.turn.id)
        const router = createPrimaryRouter(db, runtime.router.model, {
          events, steering, attachments, coord: runtime.router.coord, verifier: runtime.router.verifier,
          workerEnabled: true, publish: () => {}, timeline: () => {}, settled: () => {},
          threads: {
            workerEnabled: true, desktopEnabled: false, directory: projectDirectories([runtime.directory], []).directory,
            publish: () => {}, created: () => {},
          },
        })
        await router.execute(routerTask, signal)
      } else {
        const created = transaction(db, () => createTaskThreadInTransaction(
          db, primary, { localId: randomUUID(), title: caseId, text: prompt },
          { now: Date.now(), runEpoch, maxPromptBytes }, { key: randomUUID() },
        ))
        assert.equal(created.result, 'created')
      }
    } else {
      const target = arm === 'fast' ? fastArm : strongArm
      saveSessionConfig(db, { ...readSessionConfig(db), routingMode: 'pinned', model: target.model, thoughtLevel: target.thought })
      admit(db, primary, prompt, true, undefined, runEpoch)
    }
    const task = claimTask(db, primary, 'worker', runEpoch, Date.now())
    if (!task) {
      return {
        caseId, arm, confirmed: false, actualModel: null, actualThought: null,
        isStrongModel: false, isStrongArm: false, routingClassifierCalled: false,
        answer: null, elapsedMs: performance.now() - start, status: 'missing',
      }
    }
    if (arm === 'auto' && entry === 'thread_auto') {
      assert.equal(task.parentTurnId, null, 'auto arm must have parentTurnId === null so routingChannel executes')
    }
    const engine = observeWorker(runtime)
    let providerErrorStatus: number | undefined
    const observedEngine: typeof engine = {
      sessionCacheBackend: engine.sessionCacheBackend,
      close: () => engine.close(),
      execute(input) {
        return engine.execute({
          ...input,
          onProviderError(status) {
            providerErrorStatus = status
            input.onProviderError?.(status)
          },
        })
      },
    }
    restoreCapabilities(db, runtime)
    const worker = createPrimaryWorker({
      db, executor: observedEngine, events, permissions, attachments, workspace: runtime.workspace, fake: false, scopedReports: true,
      desktopAutomationEnabled: false,
      modelRouter: new AdaptiveModelRouter(db),
      routingChannel: runtime.router.microChannel,
    })
    const result = await worker.execute(task, signal, { drained: true })
    captureCapabilities(db, runtime)
    const elapsedMs = performance.now() - start
    const observed = runtime.telemetry.slice(offset)
    const rows = readEvaluationAttempts(db, task.id)
    const resolved = resolveRoutingArmTelemetry(observed, rows, arm, entry)
    const reply = 'reply' in result ? result.reply : undefined
    assert.ok(completeTask(db, task, result.status, Date.now(), result.failureReason ?? null, reply))
    return {
      caseId, arm,
      confirmed: resolved.confirmed,
      actualModel: resolved.actualModel,
      actualThought: resolved.actualThought,
      isStrongModel: resolved.isStrongModel,
      isStrongArm: resolved.isStrongArm,
      routingClassifierCalled: resolved.routingClassifierCalled,
      failureKind: signal.aborted ? 'timeout'
        : result.status !== 'completed'
          ? isProviderEnvironmentStatus(providerErrorStatus) ? 'environment' : classifyFailure(result.failureReason ?? 'worker_failed')
          : undefined,
      answer: resolved.confirmed ? reply?.text ?? null : null,
      elapsedMs,
      status: !resolved.confirmed ? 'missing' : result.status === 'completed' ? 'completed' : 'failed',
    }
  } catch (error) {
    return {
      caseId, arm, confirmed: false, actualModel: null, actualThought: null,
      isStrongModel: false, isStrongArm: false, routingClassifierCalled: false,
      answer: null, elapsedMs: performance.now() - start, status: 'failed',
      failureKind: classifyFailure(error),
    }
  } finally {
    permissions.close()
  }
}

export async function runRoutingL1(
  runtime: AgyRuntime,
  dataset?: RoutingL1Dataset,
  options: { entry?: RoutingEntryMode; orderOffset?: number } = {},
) {
  const data = dataset ?? await loadRoutingL1Dataset()
  const entry = options.entry ?? 'thread_auto'
  const observations: RoutingAttempt[] = []
  const orders: readonly (readonly ArmName[])[] = [
    ['fast', 'strong', 'auto'],
    ['strong', 'auto', 'fast'],
    ['auto', 'fast', 'strong'],
  ]
  for (const [idx, task] of data.tasks.entries()) {
    const order = orders[(idx + (options.orderOffset ?? 0)) % orders.length]!
    for (const arm of order) {
      observations.push(await runSingleArm(runtime, task.caseId, task.prompt, arm, entry))
    }
  }
  return {
    failureKind: observedFailureKind(observations),
    autoFailureKind: observedFailureKind(observations.filter((o) => o.arm === 'auto')),
    autoAnswer: observations.find((o) => o.arm === 'auto')?.answer ?? null,
    datasetVersion: data.version,
    entry,
    degenerates: evaluateRoutingDegenerates(data),
    ...scoreRoutingL1(data, observations),
  }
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

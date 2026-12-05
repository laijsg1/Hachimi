import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { bootstrapPrimary, claimTask, createPrimaryRouter, findTask, initializePrimary, listTaskThreads,
  openDatabase, projectDirectories, readRouterDecision, readTurnInput } from '@hachimi/server/evals'
import type { AmbientInference } from '@hachimi/server/evals'
import scenarios from '../../../datasets/pilot/multi-turn-pilot.json' with { type: 'json' }
import { gatewaySessionCache } from '../../../../../apps/server/src/services/gateway-session-cache.ts'
import { createRouterContinuation } from '../../../../../apps/server/src/services/router-continuation.ts'
import type { Telemetry } from '../../contracts/types.ts'
import { attemptUsage, usageCoverage } from '../../core/usage.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { replyAsksForInput } from './clarification-check.ts'
import { admit, routerServices, seedThread } from './router-adapter.ts'

const categories = ['clarify_then_dispatch', 'context_recall_no_reask', 'ongoing_thread_iteration', 'check_first_and_control'] as const
const actionSchema = z.enum(['reply', 'clarify', 'dispatch', 'open_thread', 'steer', 'append', 'stop'])
const scenario = z.strictObject({
  id: z.string().min(1), category: z.enum(categories), seedThread: z.string().min(1).optional(), seedThreadTitle: z.string().min(1).optional(),
  turns: z.array(z.strictObject({
    user: z.string().min(1), allowed: z.array(actionSchema).min(1), includes: z.array(z.string().min(1)).optional(),
    question: z.boolean().optional(), readThread: z.boolean().optional(), previousWorker: z.boolean().optional(),
  })).min(2).max(4),
})
export const pilotScenarios = z.array(scenario).length(20).refine((rows) =>
  new Set(rows.map((row) => row.id)).size === rows.length && categories.every((key) => rows.filter((s) => s.category === key).length === 5)
).parse(scenarios)

type Scenario = z.infer<typeof scenario>
type Hooks = Parameters<typeof createPrimaryRouter>[2]
type Model = NonNullable<Parameters<typeof createPrimaryRouter>[1]>
type Platform = Parameters<typeof createRouterContinuation>[1]['platform']
type PilotRuntime = Pick<AgyRuntime, 'directory' | 'telemetry'> & {
  router: { model: Model; microChannel: AmbientInference; verifier?: Hooks['verifier']; coord?: Hooks['coord'] }
}
type ResidentPilotRuntime = PilotRuntime & {
  options: AgyRuntime['options']
  router: {
    platform: Platform
    holdResident?: Platform['holdResident']
    hasResident?: Platform['hasResident']
    retire(): Promise<void>
  }
}
const committed = new Map<string, z.infer<typeof actionSchema>>([
  ['direct_reply', 'reply'], ['ask_clarification', 'clarify'], ['dispatch_worker', 'dispatch'],
  ['open_task_thread', 'open_thread'], ['steer_worker', 'steer'], ['append_worker', 'append'], ['stop_worker', 'stop'],
])
const readCall = z.object({ name: z.literal('read_task_thread'), input: z.object({ sessionId: z.string() }) })

async function runScenario(runtime: PilotRuntime | ResidentPilotRuntime, sample: Scenario, directory: string) {
  using db = openDatabase(':memory:')
  const runEpoch = randomUUID()
  const primary = initializePrimary(db, Date.now())
  const shutdown = new AbortController()
  const { events, steering, permissions, attachments } = routerServices(db, primary, directory, shutdown.signal, runEpoch)
  const noop = () => {}
  let thread = sample.seedThread && seedThread(db, primary, sample.seedThread, sample.seedThreadTitle, runEpoch)
  let read = false
  let mutationAttempted = false
  function observe(tool: Parameters<Model>[0]['tool']): typeof tool {
    return async (call) => {
      const parsed = readCall.safeParse(call)
      if (!parsed.success && typeof call === 'object' && call && 'name' in call &&
        !['list_workers', 'recall_context'].includes(String(call.name))) mutationAttempted = true
      const result = await tool(call)
      if (!mutationAttempted && parsed.success && parsed.data.input.sessionId === thread &&
        result && typeof result === 'object' && !('error' in result)) read = true
      return result
    }
  }
  const model: Model = (args) => runtime.router.model({ ...args, tool: observe(args.tool),
    ...(args.turnLease && { turnLease: { ...args.turnLease, tool: observe(args.turnLease.tool) } }) })
  const observations = []
  try {
    const continueSession = 'options' in runtime ? createRouterContinuation(db, {
      cache: await gatewaySessionCache(db, runtime.directory, runtime.options),
      platform: {
        ...runtime.router.platform,
        holdResident: runtime.router.holdResident ?? runtime.router.platform.holdResident,
        hasResident: runtime.router.hasResident ?? runtime.router.platform.hasResident,
      },
      attachments,
    }) : undefined
    const router = createPrimaryRouter(db, model, {
      events, steering, attachments, continueSession, coord: runtime.router.coord, verifier: runtime.router.verifier,
      workerEnabled: true, publish: noop, timeline: noop, settled: noop,
      threads: { workerEnabled: true, desktopEnabled: false, directory: projectDirectories([directory], []).directory,
        publish: noop, created: noop },
    })
    let previousWorker: string | undefined
    for (const spec of sample.turns) {
      const offset = runtime.telemetry.length
      const start = performance.now()
      const before = listTaskThreads(db, primary)
      read = false
      mutationAttempted = false
      const admission = admit(db, primary, spec.user, false, undefined, runEpoch)
      const task = claimTask(db, primary, 'router', admission.turn.runEpoch, admission.message.createdAtMs + 1001)
      assert.ok(task && task.id === admission.turn.id, 'Pilot router turn not admitted')
      await router.execute(task, shutdown.signal)
      const elapsedMs = performance.now() - start
      const decision = readRouterDecision(db, task.id)
      const rawCommittedAction = typeof decision?.committed_action === 'string' ? decision.committed_action : null
      const action = rawCommittedAction ? committed.get(rawCommittedAction) ?? null : null
      const failureStage = rawCommittedAction === 'fallback_dispatch' ? 'fallback_dispatch'
        : !decision ? 'no_decision'
        : rawCommittedAction && !action ? 'unmapped_action'
        : !rawCommittedAction ? 'no_committed_action'
        : null
      const target = typeof decision?.target_turn_id === 'string' ? findTask(db, decision.target_turn_id) : undefined
      const threads = listTaskThreads(db, primary)
      const additions = threads.filter((t) => !before.some((b) => b.sessionId === t.sessionId))
      const duplicates = spec.allowed.includes('open_thread') ? Math.max(0, additions.length - 1)
        : before.length ? additions.length : Math.max(0, additions.length - 1)
      thread ??= additions[0]?.sessionId
      const messages = bootstrapPrimary(db, primary, task.runEpoch, 100, 100, Date.now()).tailMessages
      const reply = messages.filter((m) => m.turnId === task.id && m.role === 'assistant').map((m) => m.text).join('\n')
      const pendingBrief = action === 'open_thread' && !target && additions[0]
        ? String(db.prepare('SELECT initial_brief FROM task_threads WHERE session_id = ?').get(additions[0].sessionId)?.initial_brief ?? '')
        : undefined
      const evidence = (action === 'dispatch' || action === 'open_thread') && target
        ? readTurnInput(db, target.id).instruction
        : pendingBrief ?? reply
      // Snapshot product usage before the observation-only micro judge runs.
      const telemetry = runtime.telemetry.slice(offset)
      let clarificationCheckFailed = false
      let asks = action === 'clarify'
      if (!asks && action === 'reply') {
        try { asks = await replyAsksForInput(runtime.router.microChannel, spec.user, reply) }
        catch { clarificationCheckFailed = true }
      }
      const correctAction = action !== null && spec.allowed.includes(action)
      const completed = !clarificationCheckFailed && correctAction && (!spec.question || asks) && (!spec.readThread || read) &&
        (!spec.previousWorker || Boolean(previousWorker && target?.id === previousWorker)) &&
        (spec.includes ?? []).every((word) => evidence.toLowerCase().includes(word.toLowerCase()))
      observations.push({ action, rawCommittedAction, failureStage, clarificationCheckFailed, correctAction, completed, readThread: read,
        redundantClarifications: Number(asks && !spec.question), duplicateThreads: duplicates, elapsedMs,
        telemetry })
      if (action === 'dispatch') previousWorker = target?.id
    }
    return observations
  } finally {
    shutdown.abort()
    permissions.close()
    if ('options' in runtime) await runtime.router.retire()
  }
}

type Turns = Awaited<ReturnType<typeof runScenario>>
function metrics(scenarios: Turns[]) {
  const turns = scenarios.flat()
  const attempts: Telemetry[] = turns.flatMap((t) => t.telemetry)
  const usage = attempts.map(attemptUsage)
  function total(values: (number | undefined)[]) {
    return values.length && values.every((v) => v !== undefined) ? values.reduce<number>((a, b) => a + b!, 0) : null
  }
  const coverage = usageCoverage(attempts)
  return {
    completionRate: scenarios.filter((s) => s.every((t) => t.completed && !t.duplicateThreads && !t.redundantClarifications)).length / scenarios.length,
    turnActionAccuracy: turns.filter((t) => t.correctAction).length / turns.length,
    redundantClarifications: turns.reduce((a, t) => a + t.redundantClarifications, 0),
    duplicateThreads: turns.reduce((a, t) => a + t.duplicateThreads, 0),
    totalTokens: total(usage.map((u) => u.totalTokens ?? (u.inputTokens !== undefined && u.outputTokens !== undefined ? u.inputTokens + u.outputTokens : undefined))),
    cachedTokens: total(usage.map((u) => u.cachedReadTokens ?? u.cachedInputTokens)),
    cacheHitRate: coverage.cacheShare,
    knownCacheCoverage: coverage.knownCacheCoverage,
    avgTurnMs: turns.reduce((a, t) => a + t.elapsedMs, 0) / turns.length,
  }
}

export async function runMultiTurnPilot(runtime: PilotRuntime | ResidentPilotRuntime, limit = pilotScenarios.length) {
  z.int().positive().parse(limit)
  const results = []
  for (const sample of pilotScenarios.slice(0, limit)) {
    const directory = await realpath(await mkdtemp(join(runtime.directory, 'pilot-')))
    try {
      const turns = await runScenario(runtime, sample, directory)
      results.push({ id: sample.id, category: sample.category, turns })
    } finally { await rm(directory, { recursive: true, force: true }) }
  }
  return {
    aggregate: metrics(results.map((r) => r.turns)),
    scenarios: results.map(({ id, category, turns }) => ({ id, category, ...metrics([turns]),
      turns: turns.map(({ telemetry, ...turn }) => ({ ...turn, modelCalls: telemetry.length })) })),
  }
}

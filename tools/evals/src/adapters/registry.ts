import { UnsupportedAdapterError } from '../core/failures.ts'
import type { L1Attempt } from '../core/l1-suite-registry.ts'
import { liveL1Attempt } from './hachimi/l1-suite-adapter.ts'
import { runMultiTurnPilot } from './hachimi/multi-turn-pilot.ts'
import type { DispatchCase, Target, TargetSession } from '../contracts/targets.ts'
import { degenerate, strategyNames } from './degenerate/strategies.ts'
import type { AgyRuntime } from './hachimi/agy-runtime.ts'
import { createAgyRuntime, observeWorker } from './hachimi/agy-runtime.ts'
import { replyAsksForInput } from './hachimi/clarification-check.ts'
import { extract, surprise, triage } from './hachimi/ambient-adapter.ts'
import { runAmbientAlerts } from './hachimi/ambient-alerts-adapter.ts'
import { evaluateHeartbeat } from './hachimi/heartbeat-adapter.ts'
import { judgeMemoryBatch, memoryJudgeMetadata } from './hachimi/memory-judge.ts'
import { memoryDistill } from './hachimi/memory-adapter.ts'
import { evaluateToolBudget } from './hachimi/tool-budget-adapter.ts'
import { bandit, classify } from './hachimi/routing-adapter.ts'
import { dispatch, intent } from './hachimi/router-adapter.ts'
import { pareto } from './hachimi/pareto-adapter.ts'
import { createProductTargetSession } from './hachimi/public-product-bridge.ts'
import { runProductCli as runProductSuitesCli } from './hachimi/product-suites.ts'
import { createCodexChatDreamDiagnosticJudge, createCodexChatDreamJudge } from './hachimi/product-chat-dream-scoring.ts'

export async function createTarget(name: string, _offlineOnly = false, dispatchCases?: ReadonlyMap<string, DispatchCase>): Promise<TargetSession & { runL1Unit?: L1Attempt }> {
  const strategy = strategyNames.find((value) => name === 'degenerate/' + value)
  if (strategy) return { target: degenerate(strategy), telemetry: () => [], close: async () => {} }
  if (name === 'hachimi-product' || name === 'hachimi-product-fake') {
    const mode = name === 'hachimi-product-fake' ? 'fake-agy' : 'real-agy'
    let clarifierRuntime: AgyRuntime | undefined
    let clarifierPending: Promise<AgyRuntime> | undefined
    const activeClarifier = () => {
      if (clarifierRuntime) return Promise.resolve(clarifierRuntime)
      clarifierPending ??= createAgyRuntime().then(
        (created) => { clarifierRuntime = created; return created },
        (error) => { clarifierPending = undefined; throw error },
      )
      return clarifierPending
    }
    return createProductTargetSession({
      mode,
      ...(mode === 'real-agy' && {
        memoryJudge: { ...memoryJudgeMetadata(), judge: judgeMemoryBatch },
        clarificationCheck: async (userText, replyText) =>
          replyAsksForInput((await activeClarifier()).router.channel, userText, replyText),
        onClose: async () => { await (clarifierRuntime ?? await clarifierPending?.catch(() => undefined))?.close() },
      }),
    })
  }
  if (name !== 'hachimi-prod') throw new UnsupportedAdapterError('Unknown evaluation adapter')
  // Preflight belongs to the case attempt so its failure receives the same retry
  // and evidence accounting as an unavailable runtime during inference.
  let runtime: AgyRuntime | undefined
  let runtimePending: Promise<AgyRuntime> | undefined
  async function activeRuntime() {
    if (runtime) return runtime
    runtimePending ??= createAgyRuntime().then(
      (created) => { runtime = created; return created },
      (error) => { runtimePending = undefined; throw error },
    )
    return runtimePending
  }
  const target: Target = {
    triage: async (sample) => triage((await activeRuntime()).router.channel, sample),
    extract: async (sample) => extract((await activeRuntime()).router.channel, sample),
    surprise: async (sample) => surprise((await activeRuntime()).router.channel, sample),
    classify: async (sample, repeat) => classify(await activeRuntime(), sample, repeat, dispatchCases?.get(sample.caseId)),
    bandit,
    pareto: async (sample) => pareto(await activeRuntime(), sample),
    dispatch: async (sample) => dispatch(await activeRuntime(), sample),
    intent: async (sample) => intent(await activeRuntime(), sample),
    memory: async (sample) => memoryDistill((await activeRuntime()).router.channel, sample),
    toolBudget: async (sample) => evaluateToolBudget((await activeRuntime()).router.channel, sample),
    heartbeat: async (sample) => {
      const rt = await activeRuntime()
      return evaluateHeartbeat(observeWorker(rt, undefined, rt.proactive), sample)
    },
    ambientAlerts: async (sample) => runAmbientAlerts((await activeRuntime()).router.channel, sample),
  }
  return {
    target, runL1Unit: liveL1Attempt(activeRuntime), memoryJudge: { ...memoryJudgeMetadata(), judge: judgeMemoryBatch },
    telemetry: () => runtime?.telemetry ?? [],
    close: async () => { await (runtime ?? await runtimePending?.catch(() => undefined))?.close() },
  }
}

export { offlineCheck } from './offline-check.ts'
export { smokeProof } from './hachimi/smoke-proof.ts'
function resolveProductAdapterFlag(options: string[]): string {
  const matches = options.flatMap((arg, index) => {
    if (arg === '--adapter') return [options[index + 1]]
    if (arg.startsWith('--adapter=')) return [arg.slice('--adapter='.length)]
    return []
  })
  if (matches.length > 1) throw new Error('Duplicate option --adapter')
  const value = matches.length ? matches[0] : 'hachimi-product'
  if (!value || value.startsWith('--')) throw new Error('Missing option --adapter')
  return value
}

export async function runProductCli(options: string[]) {
  const adapter = resolveProductAdapterFlag(options)
  if (adapter !== 'hachimi-product') {
    return runProductSuitesCli(options)
  }
  let judgeRuntime: AgyRuntime | undefined
  let judgePending: Promise<AgyRuntime> | undefined
  const activeJudge = () => {
    if (judgeRuntime) return Promise.resolve(judgeRuntime)
    judgePending ??= createAgyRuntime().then(
      (created) => { judgeRuntime = created; return created },
      (error) => { judgePending = undefined; throw error },
    )
    return judgePending
  }
  try {
    return await runProductSuitesCli(options, {
      checkinJudge: async (context, checkinText) =>
        replyAsksForInput((await activeJudge()).router.channel, context, checkinText),
      chatDreamJudge: createCodexChatDreamJudge(),
      chatDreamDiagnosticJudge: createCodexChatDreamDiagnosticJudge(),
    })
  } finally {
    await (judgeRuntime ?? await judgePending?.catch(() => undefined))?.close()
  }
}

export { judgeMemoryRun } from './hachimi/memory-judge.ts'

export async function runResidentPilot(limit: number) {
  const runtime = await createAgyRuntime()
  try { return await runMultiTurnPilot(runtime, limit) }
  finally { await runtime.close() }
}

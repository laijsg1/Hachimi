import { join } from 'node:path'
import { taskSourceTitleSchema } from '@hachimi/protocol'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { readRouterCheck } from '../../../apps/server/src/db/router-checks.ts'
import type { Experiment } from './session-cache-v8-evidence.ts'
import { duringPrompt, safeError, withGateway, waitFor, readAttemptUsage } from './session-cache-v8-harness.ts'
import type { WirePrompt } from './session-cache-v8-wire.ts'
import { judgeParallel } from './session-cache-v8-verdicts.ts'

const windowOf = (p?: WirePrompt) => p ? { startedAt: p.startedAt, endedAt: p.endedAt, pid: p.process.pid,
  sessionId: p.sessionId, stop: p.stop } : null

export async function check5(config: Experiment) {
  const prompt = 'Explain 7 times 6 in four short sentences directly without dispatching a worker.'
  async function paired(concurrent: boolean) {
    return withGateway({ ...config, evidenceDir: join(config.evidenceDir, concurrent ? 'parallel' : 'baseline') }, async gw => {
      const warm = await gw.postPrimaryTurn('Please acknowledge my migration plan for auth, billing and telemetry. Reply directly with READY.')
      const start = performance.now()
      const startedMs = Date.now()
      const title = gw.requestJson('/api/task-threads/source/' + warm.message.id + '?title=1')
        .then(raw => taskSourceTitleSchema.parse(raw))
      // The production budget only admits background inference before a foreground
      // Router reservation. Once admitted, the independent micro slot can overlap.
      const [titleResult, coord] = concurrent
        ? await duringPrompt(config.signal, title, () => gw.trace.prompts.find(p =>
          p.startedAt >= start && p.text.startsWith('TASK_THREAD_TITLE') && p.endedAt === null), () => gw.postPrimaryTurn(prompt))
        : [await title, await gw.postPrimaryTurn(prompt)] as const
      const micro = readAttemptUsage(gw.dbPath, { origin: 'thread_title', sinceMs: startedMs })
      const wire = gw.trace.prompts.find(p => p.startedAt >= start && p.sessionId === micro?.acpSessionId && p.text.includes('TASK_THREAD_TITLE'))
      return { coord: windowOf(coord.wire), micro: windowOf(wire), model: coord.offer?.model, thought: coord.offer?.thoughtLevel,
        sameResident: Boolean(warm.wire && coord.wire?.process === warm.wire.process && coord.wire?.sessionId === warm.wire.sessionId),
        completed: Boolean(titleResult.title && micro?.outcome === 'completed' && coord.turn.executionStatus === 'completed'),
        microModel: micro?.negotiatedModel }
    })
  }
  const errors: Record<string, string> = {}
  function missing(label: string) {
    return (error: unknown) => {
      errors[label] = safeError(error, config.runtime, [config.parentDir])
      return null
    }
  }
  const baseline = await paired(false).catch(missing('baseline'))
  const parallel = await paired(true).catch(missing('parallel'))
  const handoff = await withGateway({ ...config, evidenceDir: join(config.evidenceDir, 'handoff') }, async gw => {
    await gw.postPrimaryTurn('Dispatch a background worker to run a 60 second sleep in the sandbox and report that it finished.')
    await waitFor(AbortSignal.any([config.signal, AbortSignal.timeout(30_000)]), () =>
      readAttemptUsage(gw.dbPath, { role: 'worker' })?.outcome === 'pending')
    const start = performance.now()
    const control = await gw.postPrimaryTurn('Please stop the background worker that is waiting. Use stop_worker now.')
    const intent = readAttemptUsage(gw.dbPath, { origin: 'router_intent', turnId: control.turn.id })
    const wire = gw.trace.prompts.find(p => p.startedAt >= start && p.sessionId === intent?.acpSessionId)
    using db = openDatabase(gw.dbPath)
    const check = readRouterCheck(db, control.turn)
    const coord = windowOf(control.wire)
    const micro = windowOf(wire)
    const measured = coord?.endedAt != null && micro?.endedAt != null
    return { turnId: control.turn.id, cause: check?.cause, coord, routerIntent: micro, intentModel: intent?.negotiatedModel,
      gapMs: measured ? micro.startedAt - coord.endedAt! : null,
      passed: measured ? check?.cause === 'proposal' && check.state === 'done' && (coord.stop === 'end_turn' || coord.stop === 'cancelled') && micro.startedAt >= coord.endedAt! && intent?.outcome === 'completed' : null }
  }).catch(missing('handoff'))
  if (!baseline || !parallel) return { status: '无法判定' as const, baseline, parallel, handoff, errors }
  const matched = baseline.completed && parallel.completed && baseline.sameResident && parallel.sameResident &&
    Boolean(baseline.model && baseline.model === parallel.model && baseline.thought && baseline.thought === parallel.thought &&
      baseline.microModel && baseline.microModel === parallel.microModel && parallel.coord?.pid && parallel.micro?.pid &&
      parallel.coord.pid !== parallel.micro.pid)
  return { status: judgeParallel(parallel.coord, parallel.micro, baseline.coord, handoff?.passed ?? null, matched), baseline, parallel, handoff, errors,
    routerIncrease: baseline.coord?.endedAt && parallel.coord?.endedAt ?
      (parallel.coord.endedAt - parallel.coord.startedAt) / (baseline.coord.endedAt - baseline.coord.startedAt) - 1 : null }
}

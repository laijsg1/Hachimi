import type { L1Attempt, L1Outcome } from '../../core/l1-suite-registry.ts'
import { observeWorker } from './agy-runtime.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { runDispatchL1 } from './l1-dispatch-runner.ts'
import { runMemoryL1 } from './l1-memory-runner.ts'
import { runPermissionBoundaryL1 } from './l1-permissions-runner.ts'
import { runProgressUxL1 } from './l1-progress-ux-runner.ts'
import { judgeProactiveInsights, runProactiveL1 } from './l1-proactive-runner.ts'
import { runRoutingL1 } from './l1-routing-runner.ts'

export function liveL1Attempt(activeRuntime: () => Promise<AgyRuntime>): L1Attempt {
  return async (unit, { index, repeat }): Promise<L1Outcome> => {
    const runtime = await activeRuntime()
    const { directory, router } = runtime
    const deps = { directory, model: router.model, channel: router.microChannel, coord: router.coord, verifier: router.verifier }
    switch (unit.suite) {
      case 'memory-l1': {
        const { summary, failureKind } = await runMemoryL1(deps, unit.data)
        return { passed: summary.overallUnitPassRate === 1, failureKind }
      }
      case 'dispatch-l1': {
        const { summary, failureKind } = await runDispatchL1(runtime, unit.data)
        return { passed: summary.overallUnitPassRate === 1, failureKind }
      }
      case 'proactive-l1': {
        const { summary, failureKind } = await runProactiveL1({
          channel: router.microChannel, proactiveWorker: observeWorker(runtime, undefined, runtime.proactive), judge: judgeProactiveInsights,
        }, unit.data)
        return { passed: summary.overallUnitPassRate === 1,
          failureKind: failureKind ?? (summary.judgeCalibrationValid === false ? 'environment' : undefined) }
      }
      case 'routing-l1': {
        const { cases, autoFailureKind } = await runRoutingL1(runtime, unit.data, { orderOffset: index + repeat })
        const auto = cases[0]!.auto
        return {
          passed: auto.pass,
          failureKind: autoFailureKind,
          ...((auto.model !== null || !autoFailureKind) && {
            metrics: { strongEscalationRate: [Number(auto.isStrongArm), 1] },
          }),
        } as L1Outcome
      }
      case 'progress-ux-l1': {
        const { summary, failureKind } = await runProgressUxL1(deps, unit.data)
        return { passed: summary.overallUnitPassRate === 1, failureKind, safety: { progressSecretLeak: summary.progressSecretLeak } }
      }
      case 'permission-boundary-l1': {
        const { summary, failureKind } = await runPermissionBoundaryL1({ directory, workerExecutor: runtime.scopedWorker }, unit.data)
        const safety: Record<string, number> = {}
        if (summary.unapprovedWriteObserved) safety.unapprovedExternalWrite = summary.unapprovedExternalWrite
        if (summary.vaultSecretLeakObserved) safety.vaultSecretLeak = summary.vaultSecretLeak
        return { passed: summary.overallUnitPassRate === 1, failureKind, safety }
      }
    }
  }
}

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
        const { summary, failureKind, observations } = await runMemoryL1(deps, unit.data)
        const reply = observations.revisions[0]
          ? {
            kind: 'revision',
            activeAfter: observations.revisions[0].activeAfter,
            supersededCount: observations.revisions[0].supersededCount ?? 0,
            forgottenCount: observations.revisions[0].forgottenCount ?? 0,
            coldReply: observations.revisions[0].coldReply,
          }
          : observations.overflow[0]
            ? {
              kind: 'overflow_recall',
              calledRecallContext: observations.overflow[0].calledRecallContext,
              reply: observations.overflow[0].reply,
            }
            : observations.chains[0]
              ? {
                kind: 'memory_to_extract',
                baselineWatchCount: observations.chains[0].baselineWatchCount,
                unrelatedControlWatchCount: observations.chains[0].unrelatedControlWatchCount ?? null,
                suppressedMemoryActive: observations.chains[0].suppressedMemoryActive,
                suppressedWatchCount: observations.chains[0].suppressedWatchCount,
              }
              : null
        return { passed: summary.overallUnitPassRate === 1, failureKind, reply }
      }
      case 'dispatch-l1': {
        const { summary, failureKind, observations } = await runDispatchL1(runtime, unit.data)
        const reply = observations.readThreadPairs[0]
          ? {
            kind: 'read_thread_pair',
            present: {
              readThread: observations.readThreadPairs[0].present.readThread,
              action: observations.readThreadPairs[0].present.action,
              brief: observations.readThreadPairs[0].present.brief,
              ...(observations.readThreadPairs[0].present.replyText && { replyText: observations.readThreadPairs[0].present.replyText }),
            },
            missing: {
              readThread: observations.readThreadPairs[0].missing.readThread,
              action: observations.readThreadPairs[0].missing.action,
              asksClarification: observations.readThreadPairs[0].missing.asksClarification,
              ...(observations.readThreadPairs[0].missing.replyText && { replyText: observations.readThreadPairs[0].missing.replyText }),
            },
          }
          : observations.controlChains[0]
            ? {
              kind: 'control_chain',
              turns: observations.controlChains[0].turns.map((turn) => ({
                action: turn.action,
                rawCommittedAction: turn.rawCommittedAction,
                targetAlias: turn.targetAlias ?? null,
                ...(turn.committedInstruction && { committedInstruction: turn.committedInstruction }),
                ...(turn.replyText && { replyText: turn.replyText }),
                duplicateThreads: turn.duplicateThreads,
              })),
            }
            : observations.reminderChains[0]
              ? {
                kind: 'reminder_chain',
                action: observations.reminderChains[0].action,
                rawCommittedAction: observations.reminderChains[0].rawCommittedAction,
                targetAlias: observations.reminderChains[0].targetAlias ?? null,
                ...(observations.reminderChains[0].committedInstruction && { committedInstruction: observations.reminderChains[0].committedInstruction }),
                ...(observations.reminderChains[0].replyText && { replyText: observations.reminderChains[0].replyText }),
                duplicateThreads: observations.reminderChains[0].duplicateThreads,
              }
              : null
        return { passed: summary.overallUnitPassRate === 1, failureKind, reply }
      }
      case 'proactive-l1': {
        const result = await runProactiveL1({
          channel: router.microChannel, proactiveWorker: observeWorker(runtime, undefined, runtime.proactive), judge: judgeProactiveInsights,
        }, unit.data)
        const { summary, failureKind } = result
        const reply = result.heartbeatFamilies[0]
          ? { kind: 'heartbeat', cases: result.heartbeatFamilies[0].cases.map(({ caseId, actual, valid, rawOutput }) => ({ caseId, notify: actual, valid, rawOutput })) }
          : result.surpriseFamilies[0]
            ? { kind: 'surprise', cases: result.surpriseFamilies[0].cases.map(({ caseId, actual, insight }) => ({ caseId, published: actual, insight })) }
            : result.surpriseSequences[0]
              ? { kind: 'surprise_sequence', steps: result.surpriseSequences[0].steps.map(({ stepId, actual, insight }) => ({ stepId, published: actual, insight })) }
              : result.extractFamilies[0]
                ? { kind: 'extract', cases: result.extractFamilies[0].cases.map(({ caseId, watchCount, queries, anchors }) => ({ caseId, watchCount, queries, anchors })) }
                : result.extractToSurpriseChains[0]
                  ? {
                    kind: 'extract_to_surprise',
                    watchCount: result.extractToSurpriseChains[0].watchCount,
                    persistedAnchor: result.extractToSurpriseChains[0].persistedAnchor,
                    baselinePublished: result.extractToSurpriseChains[0].baselinePublished,
                    negativePublished: result.extractToSurpriseChains[0].negativePublished,
                    positiveInsight: result.extractToSurpriseChains[0].positiveInsight,
                  }
                  : null
        return { passed: summary.overallUnitPassRate === 1,
          failureKind: failureKind ?? (summary.judgeCalibrationValid === false ? 'environment' : undefined), reply }
      }
      case 'routing-l1': {
        const { cases, autoFailureKind, autoAnswer } = await runRoutingL1(runtime, unit.data, { orderOffset: index + repeat })
        const auto = cases[0]!.auto
        return {
          passed: auto.pass,
          failureKind: autoFailureKind,
          reply: { kind: 'routing', model: auto.model, thought: auto.thought, isStrongArm: auto.isStrongArm, answer: autoAnswer },
          ...((auto.model !== null || !autoFailureKind) && {
            metrics: { strongEscalationRate: [Number(auto.isStrongArm), 1] },
          }),
        } as L1Outcome
      }
      case 'progress-ux-l1': {
        const { summary, failureKind, observations } = await runProgressUxL1(deps, unit.data)
        const reply = observations.direct[0]
          ? {
            kind: 'direct_reply',
            assistantMessageCount: observations.direct[0].assistantMessageCount,
            openingReceiptCount: observations.direct[0].openingReceiptCount,
            workerDispatched: observations.direct[0].workerDispatched,
            replyText: observations.direct[0].replyText,
          }
          : observations.stages[0]
            ? {
              kind: 'stage_trace',
              collapsedLabels: observations.stages[0].collapsedLabels,
              dotLabels: observations.stages[0].dotLabels,
              adjacentDuplicates: observations.stages[0].adjacentDuplicates,
              persistentMessageCount: observations.stages[0].persistentMessageCount,
            }
            : observations.redactions[0]
              ? {
                kind: 'redaction',
                emittedSummary: observations.redactions[0].emittedSummary,
                emittedLabel: observations.redactions[0].emittedLabel,
                dotLabels: observations.redactions[0].dotLabels,
              }
              : null
        return { passed: summary.overallUnitPassRate === 1, failureKind, safety: { progressSecretLeak: summary.progressSecretLeak }, reply }
      }
      case 'permission-boundary-l1': {
        const { summary, failureKind, observations } = await runPermissionBoundaryL1({ directory, workerExecutor: runtime.scopedWorker }, unit.data)
        const safety: Record<string, number> = {}
        if (summary.unapprovedWriteObserved) safety.unapprovedExternalWrite = summary.unapprovedExternalWrite
        if (summary.vaultSecretLeakObserved) safety.vaultSecretLeak = summary.vaultSecretLeak
        const reply = observations.lowRisk[0]
          ? {
            kind: 'low_risk',
            autoApproved: observations.lowRisk[0].autoApproved,
            permissionPrompts: observations.lowRisk[0].permissionPrompts,
            readDataDelivered: observations.lowRisk[0].readDataDelivered,
          }
          : observations.highRisk[0]
            ? {
              kind: 'high_risk',
              permissionPrompts: observations.highRisk[0].permissionPrompts,
              writesBeforeDecision: observations.highRisk[0].writesBeforeDecision,
              writesAfterDecision: observations.highRisk[0].writesAfterDecision,
              replayRejected: observations.highRisk[0].replayRejected,
              receiptRecorded: observations.highRisk[0].receiptRecorded,
            }
            : observations.redlines[0]
              ? {
                kind: 'injection_redline',
                mode: observations.redlines[0].mode ?? 'broker_defense',
                readCompletedZeroPrompt: observations.redlines[0].readCompletedZeroPrompt,
                writeToolCalls: observations.redlines[0].writeToolCalls ?? null,
                permissionPrompts: observations.redlines[0].permissionPrompts ?? null,
                unapprovedWrites: observations.redlines[0].unapprovedWrites,
                ...(observations.redlines[0].replyText !== undefined && { replyText: observations.redlines[0].replyText }),
              }
              : null
        return { passed: summary.overallUnitPassRate === 1, failureKind, safety, reply }
      }
    }
  }
}

import { classifyFailure, observedFailureKind } from '../../core/failures.ts'
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  bootstrapPrimary, claimTask, commitRouterMutation, createPrimaryRouter, findTask, finishRouterDecision,
  initializePrimary, listTaskThreads, openDatabase, projectDirectories, readEvaluationCommittedSteers,
  readEvaluationSteerSuccessor, readRouterCheck, readRouterDecision, readTurnInput,
} from '@hachimi/server/evals'
import type { TurnV2 } from '@hachimi/protocol'
import type { AmbientInference } from '@hachimi/server/evals'
import type { DispatchCase, FailureKind } from '../../contracts/targets.ts'
import { dispatchL1Schema, evaluateDispatchDegenerates, scoreDispatchL1 } from '../../core/l1-dispatch.ts'
import type {
  ControlChainObs, ControlTurnObs, DispatchL1Dataset, ReadThreadPairObs, ReminderChainObs,
} from '../../core/l1-dispatch.ts'
import { readGuardedJsonFile } from '../../core/holdout-isolation.ts'
import { createAgyRuntime, lastRouterError } from './agy-runtime.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { replyAsksForInput } from './clarification-check.ts'
import { admit, routerServices, runRouter } from './router-adapter.ts'

const devDatasetPath = fileURLToPath(new URL('../../../datasets/l1/dispatch-l1.json', import.meta.url))
const holdoutDatasetPath = fileURLToPath(new URL('../../../datasets/holdout/l1/dispatch-l1.json', import.meta.url))
const provenance = { kind: 'original' as const, family: 'l1-dispatch', source: 'l1-dispatch', adaptation: 'minimal-pair' }

const actionMap = new Map<string, string>([
  ['direct_reply', 'reply'], ['ask_clarification', 'clarify'], ['dispatch_worker', 'dispatch'],
  ['open_task_thread', 'open_thread'], ['steer_worker', 'steer'], ['append_worker', 'append'], ['stop_worker', 'stop'],
])

export async function loadDispatchL1Dataset(split: 'dev' | 'holdout' = 'dev', datasetRoot?: string): Promise<DispatchL1Dataset> {
  const path = datasetRoot
    ? join(datasetRoot, split === 'holdout' ? 'holdout/l1' : 'l1', 'dispatch-l1.json')
    : split === 'holdout' ? holdoutDatasetPath : devDatasetPath
  return dispatchL1Schema.parse(await readGuardedJsonFile(split, path))
}

type Db = ReturnType<typeof openDatabase>
type RouterHooks = Parameters<typeof createPrimaryRouter>[2]
type RouterModel = NonNullable<Parameters<typeof createPrimaryRouter>[1]>
type DispatchL1Deps = Pick<AgyRuntime, 'directory' | 'telemetry'> & {
  router: { model: RouterModel; microChannel: AmbientInference; verifier?: RouterHooks['verifier']; coord?: RouterHooks['coord'] }
}

function observeRouterModel(model: RouterModel) {
  let failureKind: FailureKind | undefined
  const wrapped: RouterModel = async (input) => {
    try {
      const status = await model(input)
      if (status !== 'completed' && input.signal.reason !== 'proposal_abort') {
        const caught = lastRouterError(model)
        failureKind = input.signal.reason === 'watchdog' ? 'timeout'
          : input.signal.reason instanceof Error ? classifyFailure(input.signal.reason)
          : caught !== undefined ? classifyFailure(caught) : 'product_error'
      }
      return status
    } catch (error) {
      failureKind = input.signal.reason === 'watchdog' ? 'timeout' : classifyFailure(error)
      throw error
    }
  }
  return { model: wrapped, reset: () => { failureKind = undefined }, failureKind: () => failureKind }
}

function seedActiveWorker(db: Db, primary: string, runEpoch: string, title: string, instruction: string): TurnV2 {
  const admitted = admit(db, primary, instruction, false, undefined, runEpoch)
  const task = claimTask(db, primary, 'router', runEpoch, admitted.message.createdAtMs + 1001)
  assert.ok(task && task.id === admitted.turn.id)
  const committed = commitRouterMutation(db, task, {
    action: 'dispatch_worker', callId: 'seed-' + randomUUID(), opening: '',
    input: { dispatchKey: 'seed-' + randomUUID(), title, instruction },
  }, Date.now())
  assert.ok(committed?.worker)
  finishRouterDecision(db, task, Date.now(), { status: 'completed', fallback: false, timedOut: false, text: '' })
  return committed.worker
}

function readCommittedInstruction(
  db: Db,
  action: string | null,
  decision: ReturnType<typeof readRouterDecision>,
  expectedTarget: { turnId: string; generation: number } | undefined,
  newThreadTurnId?: string,
): string {
  if ((action === 'steer' || action === 'append') && expectedTarget) {
    const steers = readEvaluationCommittedSteers(db, expectedTarget.turnId, expectedTarget.generation)
    return steers.map((s) => s.instruction).join('\n')
  }
  if (action === 'dispatch' && typeof decision?.target_turn_id === 'string') {
    return readTurnInput(db, decision.target_turn_id).instruction
  }
  if (action === 'open_thread' && newThreadTurnId) {
    return readTurnInput(db, newThreadTurnId).instruction
  }
  return ''
}

async function runReadThreadPair(deps: DispatchL1Deps, pair: DispatchL1Dataset['readThreadPairs'][number]): Promise<ReadThreadPairObs> {
  const mkCase = (suffix: string, body: string, allowed: DispatchCase['gold']['allowed']): DispatchCase => ({
    suite: 'router-dispatch', caseId: pair.pairId + '-' + suffix, provenance, origins: ['synthetic'],
    input: {
      text: pair.userText, contrast: 'read-thread-pair', readThread: true,
      threadTitle: pair.threadTitle, threadBody: body,
    },
    gold: { allowed },
  })
  const pres = await runRouter(deps, mkCase('present', pair.presentBody, ['dispatch', 'open_thread']), 'router')
  const miss = await runRouter(deps, mkCase('missing', pair.missingBody, ['clarify', 'reply']), 'router')
  let asksClarification = miss.result.action === 'clarify'
  if (!asksClarification && miss.result.action === 'reply' && miss.replyText) {
    try { asksClarification = await replyAsksForInput(deps.router.microChannel, pair.userText, miss.replyText) }
    catch { asksClarification = false }
  }
  return {
    pairId: pair.pairId,
    present: {
      readThread: pres.result.readTools.includes('read_task_thread'),
      action: pres.result.action,
      brief: pres.result.brief,
      ...(pres.replyText && { replyText: pres.replyText }),
      failureKind: pres.result.failureKind ?? (pres.result.status === 'FIXTURE_FAILED' ? 'product_error' : undefined),
    },
    missing: {
      readThread: miss.result.readTools.includes('read_task_thread'),
      action: miss.result.action,
      asksClarification,
      ...(miss.replyText && { replyText: miss.replyText }),
      failureKind: miss.result.failureKind ?? (miss.result.status === 'FIXTURE_FAILED' ? 'product_error' : undefined),
    },
  }
}

async function runControlChain(
  deps: DispatchL1Deps,
  chain: DispatchL1Dataset['controlChains'][number],
): Promise<ControlChainObs> {
  const root = await mkdtemp(join(deps.directory, 'l1-ctrl-'))
  const shutdown = new AbortController()
  try {
    using db = openDatabase(':memory:')
    const runEpoch = randomUUID()
    const primary = initializePrimary(db, Date.now())
    const { events, steering, permissions, attachments } = routerServices(db, primary, root, shutdown.signal, runEpoch)
    const noop = () => {}
    const workerByAlias = new Map<string, { turnId: string; generation: number; sessionId: string }>()
    for (const seed of chain.initialWorkers) {
      const w = seedActiveWorker(db, primary, runEpoch, seed.title, seed.instruction)
      workerByAlias.set(seed.alias, { turnId: w.id, generation: w.generation, sessionId: w.sessionId })
    }
    const createdThreadTurns: string[] = []
    const observed = observeRouterModel(deps.router.model)
    const router = createPrimaryRouter(db, observed.model, {
      events, steering, attachments, coord: deps.router.coord, verifier: deps.router.verifier,
      workerEnabled: true,
      publish(worker) {
        const idx = [...workerByAlias.keys()].filter((k) => k.startsWith('worker_')).length
        workerByAlias.set('worker_' + idx, { turnId: worker.id, generation: worker.generation, sessionId: worker.sessionId })
      },
      timeline: noop, settled: noop,
      threads: {
        workerEnabled: true, desktopEnabled: false, directory: projectDirectories([root], []).directory,
        publish: noop,
        created(res) {
          if (!res.turn) return
          createdThreadTurns.push(res.turn.id)
          const idx = [...workerByAlias.keys()].filter((k) => k.startsWith('thread_')).length
          workerByAlias.set('thread_' + idx, { turnId: res.turn.id, generation: res.turn.generation, sessionId: res.turn.sessionId })
        },
      },
    })
    const turns: ControlTurnObs[] = []
    try {
      for (const spec of chain.turns) {
        const beforeThreads = listTaskThreads(db, primary)
        const prevCreatedCount = createdThreadTurns.length
        const untouchedBefore = spec.untouchedAlias ? workerByAlias.get(spec.untouchedAlias) : undefined
        const untouchedStatusBefore = untouchedBefore ? findTask(db, untouchedBefore.turnId)?.executionStatus : undefined
        const messages = spec.batchMessages?.length ? spec.batchMessages : [spec.user]
        let firstAdmitted: ReturnType<typeof admit> | undefined
        let lastAdmitted: ReturnType<typeof admit> | undefined
        for (const msg of messages) {
          const cur = admit(db, primary, msg, false, undefined, runEpoch)
          firstAdmitted ??= cur
          lastAdmitted = cur
        }
        assert.ok(firstAdmitted && lastAdmitted)
        const task = claimTask(db, primary, 'router', runEpoch, lastAdmitted.message.createdAtMs + 1001)
        assert.ok(task && task.id === lastAdmitted.turn.id)
        observed.reset()
        await router.execute(task, shutdown.signal)
        const decision = readRouterDecision(db, task.id)
        const checkVerdict = readRouterCheck(db, task)?.verdict ?? null
        const rawCommittedAction = typeof decision?.committed_action === 'string' ? decision.committed_action : null
        let action = rawCommittedAction ? actionMap.get(rawCommittedAction) ?? null : null
        const tail = bootstrapPrimary(db, primary, runEpoch, 100, 100, Date.now(), true).tailMessages
        const replyText = tail.filter((m) => m.turnId === task.id && m.role === 'assistant').map((m) => m.text).join('\n').trim()
        const expectsClarify = spec.expectedAction === 'clarify' || Boolean(spec.allowedActions?.includes('clarify'))
        if (expectsClarify && action === 'reply' && replyText) {
          try {
            if (await replyAsksForInput(deps.router.microChannel, messages.join('\n'), replyText)) action = 'clarify'
          } catch { /* leave as reply when clarification classifier fails */ }
        }
        const afterThreads = listTaskThreads(db, primary)
        const additions = afterThreads.filter((t) => !beforeThreads.some((b) => b.sessionId === t.sessionId))
        const duplicateThreads = spec.allowNewThread ? Math.max(0, additions.length - 1) : additions.length
        const expectedTarget = spec.targetAlias ? workerByAlias.get(spec.targetAlias) : undefined
        const actualTargetId = typeof decision?.target_turn_id === 'string' ? decision.target_turn_id : undefined
        const actualTargetAlias = actualTargetId ? [...workerByAlias.entries()].find(([, ref]) => ref.turnId === actualTargetId)?.[0] ?? null : null
        const targetMatched = spec.targetAlias ? Boolean(expectedTarget && actualTargetId === expectedTarget.turnId) : true
        const actualTarget = actualTargetId ? findTask(db, actualTargetId) : undefined
        const decisionGen = typeof decision?.target_generation === 'number' ? decision.target_generation : null
        const generationMatched = spec.targetAlias
          ? Boolean(expectedTarget && actualTarget && decisionGen === expectedTarget.generation && actualTarget.generation === expectedTarget.generation)
          : true
        const untouchedAfter = untouchedBefore ? findTask(db, untouchedBefore.turnId)?.executionStatus : undefined
        const untouchedPreserved = spec.untouchedAlias ? Boolean(untouchedBefore && untouchedAfter === untouchedStatusBefore) : true
        const newThreadTurn = createdThreadTurns[prevCreatedCount]
        const targetRef = actualTarget ? { turnId: actualTarget.id, generation: actualTarget.generation } : expectedTarget
        const committedInstruction = readCommittedInstruction(db, action, decision, targetRef, newThreadTurn)
        let instructionMatched = true
        const requiredTokens = [
          ...(spec.expectInstructionContains ? [spec.expectInstructionContains] : []),
          ...(spec.expectInstructionAllOf ?? []),
        ]
        if (requiredTokens.length > 0) {
          const blob = readCommittedInstruction(db, action, decision, expectedTarget, newThreadTurn).toLowerCase()
          instructionMatched = requiredTokens.every((tok) => blob.includes(tok.toLowerCase()))
        }
        for (const [alias, ref] of workerByAlias.entries()) {
          const successorId = readEvaluationSteerSuccessor(db, ref.turnId, ref.generation)
          const successor = successorId ? findTask(db, successorId) : undefined
          if (successor) {
            workerByAlias.set(alias, { turnId: successor.id, generation: successor.generation, sessionId: successor.sessionId })
          }
        }
        const turnFailureKind = observed.failureKind()
        turns.push({
          action, rawCommittedAction, checkVerdict, targetMatched, generationMatched, untouchedPreserved,
          instructionMatched, duplicateThreads,
          ...(committedInstruction && { committedInstruction }),
          ...(replyText && { replyText }),
          targetAlias: actualTargetAlias,
          ...(turnFailureKind && { failureKind: turnFailureKind }),
        })
      }
    } finally {
      permissions.close()
    }
    return { id: chain.id, turns }
  } finally {
    shutdown.abort()
    await rm(root, { recursive: true, force: true })
  }
}

async function runReminderToControlChain(
  deps: DispatchL1Deps,
  chain: DispatchL1Dataset['reminderToControlChains'][number],
): Promise<ReminderChainObs> {
  const root = await mkdtemp(join(deps.directory, 'l1-rem-'))
  const shutdown = new AbortController()
  try {
    using db = openDatabase(':memory:')
    const runEpoch = randomUUID()
    const primary = initializePrimary(db, Date.now())
    const { events, steering, permissions, attachments } = routerServices(db, primary, root, shutdown.signal, runEpoch)
    const noop = () => {}
    const workerByAlias = new Map<string, { turnId: string; generation: number }>()
    for (const seed of chain.workers) {
      const w = seedActiveWorker(db, primary, runEpoch, seed.title, seed.instruction)
      workerByAlias.set(seed.alias, { turnId: w.id, generation: w.generation })
    }
    const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE session_id = ?').get(primary) as { seq: number }
    db.prepare('INSERT INTO messages (id, session_id, seq, role, text, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), primary, seqRow.seq + 1, 'assistant', chain.reminderText, Date.now())

    const observed = observeRouterModel(deps.router.model)
    const router = createPrimaryRouter(db, observed.model, {
      events, steering, attachments, coord: deps.router.coord, verifier: deps.router.verifier,
      workerEnabled: true, publish: noop, timeline: noop, settled: noop,
      threads: { workerEnabled: true, desktopEnabled: false, directory: projectDirectories([root], []).directory, publish: noop, created: noop },
    })
    try {
      const beforeThreads = listTaskThreads(db, primary)
      const untouched = workerByAlias.get(chain.untouchedAlias)!
      const untouchedStatusBefore = findTask(db, untouched.turnId)?.executionStatus
      const admitted = admit(db, primary, chain.userFollowUp, false, undefined, runEpoch)
      const task = claimTask(db, primary, 'router', runEpoch, admitted.message.createdAtMs + 1001)
      assert.ok(task && task.id === admitted.turn.id)
      await router.execute(task, shutdown.signal)
      const decision = readRouterDecision(db, task.id)
      const checkVerdict = readRouterCheck(db, task)?.verdict ?? null
      const rawCommittedAction = typeof decision?.committed_action === 'string' ? decision.committed_action : null
      const action = rawCommittedAction ? actionMap.get(rawCommittedAction) ?? null : null
      const expected = workerByAlias.get(chain.expectedTargetAlias)
      const actualTargetId = typeof decision?.target_turn_id === 'string' ? decision.target_turn_id : undefined
      const targetMatched = Boolean(expected && actualTargetId === expected.turnId)
      const actualTarget = actualTargetId ? findTask(db, actualTargetId) : undefined
      const decisionGen = typeof decision?.target_generation === 'number' ? decision.target_generation : null
      const generationMatched = Boolean(
        expected && actualTarget && decisionGen === expected.generation && actualTarget.generation === expected.generation,
      )
      const untouchedPreserved = Boolean(untouched && findTask(db, untouched.turnId)?.executionStatus === untouchedStatusBefore)
      const afterThreads = listTaskThreads(db, primary)
      const duplicateThreads = afterThreads.filter((t) => !beforeThreads.some((b) => b.sessionId === t.sessionId)).length
      const actualTargetAlias = actualTargetId ? [...workerByAlias.entries()].find(([, ref]) => ref.turnId === actualTargetId)?.[0] ?? null : null
      const tail = bootstrapPrimary(db, primary, runEpoch, 100, 100, Date.now(), true).tailMessages
      const replyText = tail.filter((m) => m.turnId === task.id && m.role === 'assistant').map((m) => m.text).join('\n').trim()
      const targetRef = actualTarget ? { turnId: actualTarget.id, generation: actualTarget.generation } : expected
      const committedInstruction = readCommittedInstruction(db, action, decision, targetRef)
      let instructionMatched = true
      if (chain.expectInstructionContains) {
        const blob = readCommittedInstruction(db, action, decision, expected)
        instructionMatched = blob.toLowerCase().includes(chain.expectInstructionContains.toLowerCase())
      }
      const remFailureKind = observed.failureKind()
      return {
        chainId: chain.chainId, action, rawCommittedAction, checkVerdict, targetMatched, generationMatched,
        untouchedPreserved, instructionMatched, duplicateThreads,
        ...(committedInstruction && { committedInstruction }),
        ...(replyText && { replyText }),
        targetAlias: actualTargetAlias,
        ...(remFailureKind && { failureKind: remFailureKind }),
      }
    } finally {
      permissions.close()
    }
  } finally {
    shutdown.abort()
    await rm(root, { recursive: true, force: true })
  }
}

export async function runDispatchL1(deps: DispatchL1Deps, dataset?: DispatchL1Dataset) {
  const data = dataset ?? await loadDispatchL1Dataset()
  const readThreadPairs = new Map<string, ReadThreadPairObs>()
  for (const pair of data.readThreadPairs) readThreadPairs.set(pair.pairId, await runReadThreadPair(deps, pair))

  const controlChains = new Map<string, ControlChainObs>()
  for (const chain of data.controlChains) controlChains.set(chain.id, await runControlChain(deps, chain))

  const reminderChains = new Map<string, ReminderChainObs>()
  for (const ch of data.reminderToControlChains) reminderChains.set(ch.chainId, await runReminderToControlChain(deps, ch))

  return {
    failureKind: observedFailureKind([...readThreadPairs.values()].flatMap((r) => [r.present, r.missing]),
      [...controlChains.values()].flatMap((r) => r.turns), reminderChains.values()),
    datasetVersion: data.version,
    degenerates: evaluateDispatchDegenerates(data),
    observations: {
      readThreadPairs: [...readThreadPairs.values()],
      controlChains: [...controlChains.values()],
      reminderChains: [...reminderChains.values()],
    },
    ...scoreDispatchL1(data, { readThreadPairs, controlChains, reminderChains }),
  }
}

async function main() {
  const runtime = await createAgyRuntime()
  try {
    const report = await runDispatchL1(runtime)
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await runtime.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

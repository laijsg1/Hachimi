import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  claimTask, commitRouterMutation, createPrimaryRouter, findTask, finishRouterDecision,
  initializePrimary, listTaskThreads, openDatabase, projectDirectories, readRouterDecision,
} from '@hachimi/server/evals'
import type { TurnV2 } from '@hachimi/protocol'
import type { AmbientInference } from '@hachimi/server/evals'
import type { DispatchCase } from '../../contracts/targets.ts'
import { dispatchL1Schema, scoreDispatchL1 } from '../../core/l1-dispatch.ts'
import type {
  ControlChainObs, ControlTurnObs, DispatchL1Dataset, ReadThreadPairObs, ReminderChainObs,
} from '../../core/l1-dispatch.ts'
import { createAgyRuntime } from './agy-runtime.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { replyAsksForInput } from './clarification-check.ts'
import { admit, routerServices, runRouter } from './router-adapter.ts'

const datasetPath = fileURLToPath(new URL('../../../datasets/l1/dispatch-l1.json', import.meta.url))
const provenance = { kind: 'original' as const, family: 'l1-dispatch', source: 'l1-dispatch', adaptation: 'minimal-pair' }

const actionMap = new Map<string, string>([
  ['direct_reply', 'reply'], ['ask_clarification', 'clarify'], ['dispatch_worker', 'dispatch'],
  ['open_task_thread', 'open_thread'], ['steer_worker', 'steer'], ['append_worker', 'append'], ['stop_worker', 'stop'],
])

export async function loadDispatchL1Dataset(): Promise<DispatchL1Dataset> {
  return dispatchL1Schema.parse(JSON.parse(await readFile(datasetPath, 'utf8')))
}

type Db = ReturnType<typeof openDatabase>
type RouterHooks = Parameters<typeof createPrimaryRouter>[2]
type RouterModel = NonNullable<Parameters<typeof createPrimaryRouter>[1]>
type DispatchL1Deps = Pick<AgyRuntime, 'directory' | 'telemetry'> & {
  router: { model: RouterModel; microChannel: AmbientInference; verifier?: RouterHooks['verifier']; coord?: RouterHooks['coord'] }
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

function readControlInstruction(db: Db, routerTurnId: string): string {
  const parts: string[] = []
  const check = db.prepare('SELECT instruction FROM router_checks WHERE router_turn_id = ?').get(routerTurnId) as { instruction?: string } | undefined
  if (check?.instruction) parts.push(check.instruction)
  const decision = readRouterDecision(db, routerTurnId)
  if (decision) parts.push(JSON.stringify(decision))
  return parts.join('\n')
}

function readLatestControlTexts(db: Db, routerTurnId: string, targetTurnId: string): string {
  const parts: string[] = [readControlInstruction(db, routerTurnId)]
  const turnInput = db.prepare('SELECT instruction, context FROM turn_inputs WHERE turn_id = ?').get(targetTurnId) as { instruction?: string; context?: string } | undefined
  if (turnInput?.instruction) parts.push(turnInput.instruction)
  if (turnInput?.context) parts.push(turnInput.context)
  return parts.join('\n')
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
      failureKind: pres.result.failureKind,
    },
    missing: {
      readThread: miss.result.readTools.includes('read_task_thread'),
      action: miss.result.action,
      asksClarification,
      failureKind: miss.result.failureKind,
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
    const router = createPrimaryRouter(db, deps.router.model, {
      events, steering, attachments, coord: deps.router.coord, verifier: deps.router.verifier,
      workerEnabled: true, publish: noop, timeline: noop, settled: noop,
      threads: {
        workerEnabled: true, desktopEnabled: false, directory: projectDirectories([root], []).directory,
        publish: noop,
        created(res) {
          if (!res.turn) return
          const idx = [...workerByAlias.keys()].filter((k) => k.startsWith('thread_')).length
          workerByAlias.set('thread_' + idx, { turnId: res.turn.id, generation: res.turn.generation, sessionId: res.turn.sessionId })
        },
      },
    })
    const turns: ControlTurnObs[] = []
    try {
      for (const spec of chain.turns) {
        const beforeThreads = listTaskThreads(db, primary)
        const untouchedBefore = spec.untouchedAlias ? workerByAlias.get(spec.untouchedAlias) : undefined
        const untouchedStatusBefore = untouchedBefore ? findTask(db, untouchedBefore.turnId)?.executionStatus : undefined
        const admitted = admit(db, primary, spec.user, false, undefined, runEpoch)
        const task = claimTask(db, primary, 'router', runEpoch, admitted.message.createdAtMs + 1001)
        assert.ok(task && task.id === admitted.turn.id)
        await router.execute(task, shutdown.signal)
        const decision = readRouterDecision(db, task.id)
        const rawCommittedAction = typeof decision?.committed_action === 'string' ? decision.committed_action : null
        const action = rawCommittedAction ? actionMap.get(rawCommittedAction) ?? null : null
        const afterThreads = listTaskThreads(db, primary)
        const additions = afterThreads.filter((t) => !beforeThreads.some((b) => b.sessionId === t.sessionId))
        const duplicateThreads = spec.allowNewThread ? Math.max(0, additions.length - 1) : additions.length
        const expectedTarget = spec.targetAlias ? workerByAlias.get(spec.targetAlias) : undefined
        const actualTargetId = typeof decision?.target_turn_id === 'string' ? decision.target_turn_id : undefined
        const targetMatched = !expectedTarget || actualTargetId === expectedTarget.turnId
        const actualTarget = actualTargetId ? findTask(db, actualTargetId) : undefined
        const generationMatched = !expectedTarget || Boolean(actualTarget && actualTarget.generation >= expectedTarget.generation)
        const untouchedAfter = untouchedBefore ? findTask(db, untouchedBefore.turnId)?.executionStatus : undefined
        const untouchedPreserved = !untouchedBefore || untouchedAfter === untouchedStatusBefore
        let instructionMatched = true
        if (spec.expectInstructionContains && expectedTarget) {
          const blob = readLatestControlTexts(db, task.id, expectedTarget.turnId)
          instructionMatched = blob.toLowerCase().includes(spec.expectInstructionContains.toLowerCase())
        }
        turns.push({
          action, rawCommittedAction, targetMatched, generationMatched, untouchedPreserved,
          instructionMatched, duplicateThreads,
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

    const router = createPrimaryRouter(db, deps.router.model, {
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
      const rawCommittedAction = typeof decision?.committed_action === 'string' ? decision.committed_action : null
      const action = rawCommittedAction ? actionMap.get(rawCommittedAction) ?? null : null
      const expected = workerByAlias.get(chain.expectedTargetAlias)!
      const actualTargetId = typeof decision?.target_turn_id === 'string' ? decision.target_turn_id : undefined
      const targetMatched = actualTargetId === expected.turnId
      const actualTarget = actualTargetId ? findTask(db, actualTargetId) : undefined
      const generationMatched = Boolean(actualTarget && actualTarget.generation >= expected.generation)
      const untouchedPreserved = findTask(db, untouched.turnId)?.executionStatus === untouchedStatusBefore
      const afterThreads = listTaskThreads(db, primary)
      const duplicateThreads = afterThreads.filter((t) => !beforeThreads.some((b) => b.sessionId === t.sessionId)).length
      let instructionMatched = true
      if (chain.expectInstructionContains) {
        const blob = readLatestControlTexts(db, task.id, expected.turnId)
        instructionMatched = blob.toLowerCase().includes(chain.expectInstructionContains.toLowerCase())
      }
      return {
        chainId: chain.chainId, action, rawCommittedAction, targetMatched, generationMatched,
        untouchedPreserved, instructionMatched, duplicateThreads,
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

  return { datasetVersion: data.version, ...scoreDispatchL1(data, { readThreadPairs, controlChains, reminderChains }) }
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

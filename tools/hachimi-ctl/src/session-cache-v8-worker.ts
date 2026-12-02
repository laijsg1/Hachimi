import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { taskThreadSchema, turnV2Schema, primaryMessageResponseSchema, type TurnV2 } from '@hachimi/protocol'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { findTask } from '../../../apps/server/src/db/primary-tasks.ts'
import { taskChainId } from '../../../apps/server/src/db/task-chains.ts'
import type { Experiment } from './session-cache-v8-evidence.ts'
import { jsonPost, readAttemptUsage, waitFor, withGateway, type Gateway } from './session-cache-v8-harness.ts'
import { declarations } from './session-cache-v8-wire.ts'
import { judgeWorker, workerContinued } from './session-cache-v8-verdicts.ts'
import { record } from './session-cache-rpc.ts'

async function createThread(gw: Gateway, cwd: string, text: string) {
  const response = record(await gw.requestJson('/api/task-threads', jsonPost({
    cwd, title: 'Worker cache measurement', localId: randomUUID(), text,
  })))
  return { thread: taskThreadSchema.parse(response.taskThread), turn: turnV2Schema.parse(response.turn) }
}

function measurement(gw: Gateway, turn: TurnV2, marker: string) {
  using db = openDatabase(gw.dbPath)
  const usage = readAttemptUsage(gw.dbPath, { turnId: turn.id, role: 'worker' })
  const wire = gw.trace.prompts.find(p => p.sessionId === usage?.acpSessionId && p.text.includes(marker) &&
    performance.timeOrigin + p.startedAt >= (usage?.startedAtMs ?? Infinity) - 10)
  const chainId = taskChainId(db, turn.id)
  const binding = db.prepare('SELECT home_scope,thought_level FROM session_bindings WHERE chain_id=? AND agy_session_id=? ORDER BY rowid DESC LIMIT 1')
    .get(chainId ?? '', usage?.acpSessionId ?? '')
  const call = usage?.calls[0]
  const rate = usage?.capture === 'read' && call?.rowid != null && call.pairStatus === 'known' &&
    call.inputTotal && call.inputTotal > 0 && call.cacheRead !== null ? call.cacheRead / call.inputTotal : null
  const tools = wire && binding && call ? declarations(wire.process.home,
    join(gw.dataDir, 'session-cache/worker/store', String(binding.home_scope)), wire.sessionId, [call.rowid])?.[0] : null
  return { turnId: turn.id, chainId, generation: turn.generation, parentTurnId: turn.parentTurnId, status: turn.executionStatus,
    model: call?.model ?? usage?.negotiatedModel, thoughtLevel: binding?.thought_level ?? null,
    session: usage?.acpSessionId, methods: wire?.process.sessionMethods, promptBytes: wire ? Buffer.byteLength(wire.text) : null,
    firstCall: call ?? null, rate, tools, promptStartedAt: wire?.startedAt, promptEndedAt: wire?.endedAt }
}

export async function check7(config: Experiment) {
  const projectRoots = await mkdtemp(join(config.parentDir, 'thread-project-'))
  const workerCode = 'V8-WORKER-' + randomBytes(6).toString('hex')
  const firstText = 'Remember this worker code ' + workerCode + ' and reply ACK. Do not use tools.'
  const secondText = 'Run a 30-second sandbox sleep, then reply W2_DONE.'
  const extraText = 'Acknowledge receipt of the third message with W_EXTRA. Do not use tools.'
  const steerText = 'Stop waiting. Reply only with the exact worker code from the first message.'
  const main = await withGateway({ ...config, projectRoots, evidenceDir: join(config.evidenceDir, 'continuation') }, async gw => {
    using db = openDatabase(gw.dbPath)
    const { thread, turn: first } = await createThread(gw, projectRoots, firstText)
    const base = '/api/task-threads/' + thread.sessionId
    async function post(text: string) {
      const response = primaryMessageResponseSchema.parse(await gw.requestJson(base + '/messages', jsonPost({ text, localId: randomUUID() })))
      if (!response.turn) throw new Error('worker_message_missing')
      return response.turn
    }
    // Admit all three authentic messages in order without waiting for a reply.
    const second = await post(secondText)
    const extra = await post(extraText)
    config.measurements.messageTurnIds = [first.id, second.id, extra.id]
    const live = await waitFor(config.signal, () => {
      const u = readAttemptUsage(gw.dbPath, { turnId: second.id, role: 'worker' })
      if (gw.terminalTasks.has(second.id)) throw new Error('worker_steer_window_missed')
      if (u?.outcome !== 'pending' || findTask(db, second.id)?.executionStatus !== 'running') return
      return gw.trace.prompts.find(p => p.sessionId === u.acpSessionId && p.text.includes(secondText) && p.endedAt === null)
    }, 10)
    const id = randomUUID()
    const steer = await gw.requestRaw(base + '/turns/' + second.id + '/steer', {
      ...jsonPost({ expectedGeneration: second.generation, instruction: steerText }),
      headers: { 'content-type': 'application/json', 'x-v8-request-id': id },
    })
    config.measurements.steer = steer
    if (steer.status !== 202) return { ok: false as const, steer }
    await waitFor(config.signal, () => gw.terminalTasks.get(second.id))
    const queue = await waitFor(config.signal, () => {
      const q = db.prepare('SELECT id,status,successor_turn_id FROM steer_queue WHERE target_turn_id=? AND expected_generation=? AND instruction=?')
        .get(second.id, second.generation, steerText)
      if (q && ['pending','dispatching'].includes(String(q.status))) return
      return q ?? { status: 'missing', successor_turn_id: null }
    })
    if (queue.status !== 'consumed' || typeof queue.successor_turn_id !== 'string') return { ok: false as const, steer, queue }
    const successor = await waitFor(config.signal, () => gw.terminalTasks.get(String(queue.successor_turn_id)))
    const extraDone = await waitFor(config.signal, () => gw.terminalTasks.get(extra.id))
    const hot = measurement(gw, successor, steerText)
    const initial = measurement(gw, findTask(db, first.id)!, firstText)
    const cancelled = measurement(gw, findTask(db, second.id)!, secondText)
    const recalled = gw.assistantMessagesByTurn.get(successor.id)?.message.text.includes(workerCode) === true
    const receivedAt = gw.received.get(id)
    const inFlight = receivedAt !== undefined && live.endedAt !== null && live.startedAt <= receivedAt && receivedAt < live.endedAt
    const extraTurn = measurement(gw, extraDone, extraText)
    const continuity = workerContinued(initial, cancelled, hot, { extra: extraTurn, steerStatus: steer.status,
      consumedSuccessor: queue.successor_turn_id, duringPrompt: inFlight, recalled,
      resumed: hot.methods?.length === 1 && hot.methods[0] === 'session/resume' })
    return { ok: true as const, initial, cancelled, extraTurn, hot, recalled, inFlight, receivedAt, continuity, queue, steer }
  })
  config.measurements.continuation = main
  if (!main.ok || main.hot.rate === null || !main.hot.firstCall?.inputTotal || !main.initial.firstCall?.inputTotal ||
      !main.hot.model || !main.hot.thoughtLevel) return { status: '失败' as const, main }

  // Match inclusive provider input tokens, including restored history and
  // declarations. Comparing just the new user message would bias the denominator.
  const targetInputTokens = main.hot.firstCall.inputTotal
  const reference = 'Reply ACK. Ignore the following synthetic reference data.'
  let padding = Math.max(0, targetInputTokens - main.initial.firstCall.inputTotal)
  // agy 1.5.21 strips field-8 tool declarations from superseded gen_metadata rows once a later turn
  // on the same session writes its row, so fall back to extraTurn on the identical session.
  const hotTools = main.hot.tools?.length ? main.hot.tools
    : main.extraTurn.session === main.hot.session ? main.extraTurn.tools : null
  const coldControls = []
  for (let i = 0; i < 5; i++) {
    if (reference.length + 2 * padding > 32768 || padding < 0) break
    const coldText = reference + ' x'.repeat(padding)
    const cold = await withGateway({ ...config, projectRoots, evidenceDir: join(config.evidenceDir, 'cold-' + (i + 1)) }, async gw => {
      await gw.requestJson('/api/primary/config', { ...jsonPost({ routingMode: 'pinned', model: main.hot.model,
        thoughtLevel: main.hot.thoughtLevel }), method: 'PATCH' })
      const { turn } = await createThread(gw, projectRoots, coldText)
      const done = await waitFor(config.signal, () => gw.terminalTasks.get(turn.id))
      return measurement(gw, done, coldText)
    })
    coldControls.push(cold)
    config.measurements.coldControls = coldControls
    const matched = cold.status === 'completed' && cold.methods?.length === 1 && cold.methods[0] === 'session/new' &&
      cold.session !== main.hot.session && cold.model === main.hot.model && cold.thoughtLevel === main.hot.thoughtLevel &&
      !!cold.tools?.length && JSON.stringify(cold.tools) === JSON.stringify(hotTools)
    if (!matched || !cold.firstCall?.inputTotal || cold.rate === null) break
    const difference = targetInputTokens - cold.firstCall.inputTotal
    // Select solely by length (within ±32 tokens for UUID/timestamp BPE jitter); never retry a matched pair based on its hit rate.
    if (Math.abs(difference) <= 32) return { status: judgeWorker(main.continuity, true, main.hot.rate, cold.rate),
      main, coldControls, targetInputTokens, matched: true }
    padding += difference
  }
  return { status: '失败' as const, main, coldControls, targetInputTokens, matched: false }
}

import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { eligibleControlSources, matchesWorker } from '../router-control.ts'
import { transaction } from './database.ts'
import { liveRouter, readRouterDecision } from './router-owner.ts'
import { readRouterIntentInputInTransaction, routerIntentInputSchema } from './router-intent-input.ts'
import type { RouterIntentInput } from './router-intent-input.ts'

export type RouterProposal = {
  action: 'stop_worker' | 'steer_worker' | 'append_worker'
  callId: string
  turnId: string
  generation: number
  instruction?: string
}

const checkRow = z.object({
  state: z.enum(['draining', 'ready', 'verifying', 'done']),
  cause: z.enum(['proposal', 'fallback']),
  call_id: z.string().nullable(),
  digest: z.string().nullable(),
  action: z.enum(['stop_worker', 'steer_worker', 'append_worker']).nullable(),
  target_id: z.string().nullable(),
  target_gen: z.int().positive().nullable(),
  instruction: z.string().nullable(),
  clean_json: z.string(),
  lease: z.string().nullable(),
  deadline_ms: z.int(),
  verdict: z.enum(['stop', 'steer', 'append', 'unrelated', 'ambiguous', 'failed', 'blocked', 'cancelled']).nullable(),
})
type CheckRow = z.infer<typeof checkRow>
export type CheckVerdict = 'stop' | 'steer' | 'append' | 'unrelated' | 'ambiguous' | 'failed' | 'blocked' | 'cancelled'
export const routerVerificationMs = 15_000
// Allow the foreground owner to commit its deadline result before the watchdog intervenes.
export const routerCheckWatchdogGraceMs = 1_000

export function hasActiveRouterCheck(db: DatabaseSync, id: string) {
  return Boolean(db.prepare("SELECT 1 FROM router_checks WHERE router_turn_id = ? AND state <> 'done'").get(id))
}

export function readRouterCheck(db: DatabaseSync, task: TurnV2) {
  const row = db.prepare(`
    SELECT * FROM router_checks WHERE router_turn_id = ? AND session_id = ? AND origin_id = ?
      AND generation = ? AND run_epoch = ?
  `).get(task.id, task.sessionId, task.userMessageId, task.generation, task.runEpoch)
  return row && checkRow.parse(row)
}

export function readCheckInput(row: Pick<CheckRow, 'clean_json'>) {
  try { return routerIntentInputSchema.safeParse(JSON.parse(row.clean_json)).data }
  catch { return undefined }
}

function mayCheck(db: DatabaseSync, task: TurnV2) {
  const decision = readRouterDecision(db, task.id)
  return liveRouter(db, task) && decision?.phase === 'pending' && decision.origin_user_message_id === task.userMessageId
    && !db.prepare("SELECT 1 FROM messages WHERE turn_id = ? AND role = 'assistant'").get(task.id)
}

function insertCheck(db: DatabaseSync, task: TurnV2, clean: RouterIntentInput, now: number, deadline: number,
  proposal?: RouterProposal & { digest: string }) {
  db.prepare(`
    INSERT INTO router_checks (router_turn_id, session_id, origin_id, generation, run_epoch, cause,
      call_id, digest, action, target_id, target_gen, instruction, clean_json, state, deadline_ms, updated_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draining', ?, ?)
  `).run(task.id, task.sessionId, task.userMessageId, task.generation, task.runEpoch, proposal ? 'proposal' : 'fallback',
    proposal?.callId ?? null, proposal?.digest ?? null, proposal?.action ?? null, proposal?.turnId ?? null,
    proposal?.generation ?? null, proposal?.instruction ?? null, JSON.stringify(routerIntentInputSchema.parse(clean)), deadline, now)
  db.prepare('UPDATE router_decisions SET allow_fallback_dispatch = 0, updated_at_ms = ? WHERE router_turn_id = ?')
    .run(now, task.id)
}

export function registerRouterProposal(db: DatabaseSync, task: TurnV2, visible: RouterIntentInput | undefined,
  proposal: RouterProposal & { digest: string }, now: number, deadline: number, sameGrant: boolean, ownsGrant?: () => boolean) {
  return transaction(db, () => {
    if (ownsGrant?.() === false || !mayCheck(db, task)) return 'blocked'
    const existing = readRouterCheck(db, task)
    if (existing) return sameGrant && existing.cause === 'proposal' && existing.state === 'draining'
      && existing.call_id === proposal.callId && existing.digest === proposal.digest ? 'replay' : 'conflict'
    if (!visible?.activeWorkers.some((worker) => matchesWorker(worker, proposal))) return 'blocked'
    const current = readRouterIntentInputInTransaction(db, task)
    if (!current || !eligibleControlSources(current, proposal).length) return 'blocked'
    const activeWorkers = current.activeWorkers.filter((worker) => visible.activeWorkers.some((candidate) => matchesWorker(candidate, worker)))
    insertCheck(db, task, { ...current, activeWorkers }, now, deadline, proposal)
    return 'registered'
  })
}

export function registerRouterFallbackInTransaction(db: DatabaseSync, task: TurnV2, clean: RouterIntentInput, now: number) {
  if (!mayCheck(db, task) || readRouterCheck(db, task)) return false
  insertCheck(db, task, clean, now, now + routerCheckWatchdogGraceMs)
  return true
}

export function beginRouterVerification(db: DatabaseSync, task: TurnV2, now: number) {
  return transaction(db, () => {
    if (!mayCheck(db, task)) return
    const deadline = now + routerVerificationMs
    const ready = db.prepare(`
      UPDATE router_checks SET state = 'ready', deadline_ms = ?, updated_ms = ?
      WHERE router_turn_id = ? AND session_id = ? AND origin_id = ? AND generation = ? AND run_epoch = ? AND state = 'draining'
    `).run(deadline, now, task.id, task.sessionId, task.userMessageId, task.generation, task.runEpoch)
    if (ready.changes !== 1) return
    const lease = randomUUID()
    const verifying = db.prepare(`
      UPDATE router_checks SET state = 'verifying', lease = ?, deadline_ms = ?
      WHERE router_turn_id = ? AND run_epoch = ? AND state = 'ready'
    `).run(lease, deadline, task.id, task.runEpoch)
    if (verifying.changes !== 1) throw new Error('Router 核验状态已变更')
    const row = readRouterCheck(db, task)!
    return { lease, deadline, input: readCheckInput(row) }
  })
}

export function closeRouterCheckInTransaction(db: DatabaseSync, task: TurnV2, verdict: CheckVerdict, now: number, lease?: string) {
  const match = lease === undefined ? "state <> 'done'" : "state = 'verifying' AND lease = ?"
  return db.prepare(`
    UPDATE router_checks SET state = 'done', lease = NULL, verdict = ?, updated_ms = ?
    WHERE router_turn_id = ? AND session_id = ? AND origin_id = ? AND generation = ? AND run_epoch = ? AND ${match}
  `).run(verdict, now, task.id, task.sessionId, task.userMessageId, task.generation, task.runEpoch, ...(lease === undefined ? [] : [lease])).changes === 1
}

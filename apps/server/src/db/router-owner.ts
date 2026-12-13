import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { findTask } from './primary-tasks.ts'

export function readRouterDecision(db: DatabaseSync, routerId: string) {
  return db.prepare('SELECT * FROM router_decisions WHERE router_turn_id = ?').get(routerId)
}

export function liveRouter(db: DatabaseSync, task: TurnV2) {
  const live = findTask(db, task.id)
  return live?.source === 'router' && live.executionStatus === 'running' && live.sessionId === task.sessionId
    && live.userMessageId === task.userMessageId && live.generation === task.generation && live.runEpoch === task.runEpoch
    ? live : undefined
}

export function insertRouterDecision(db: DatabaseSync, task: TurnV2, allowFallback: boolean, now: number) {
  db.prepare(`
    INSERT INTO router_decisions (router_turn_id, origin_user_message_id, allow_fallback_dispatch, updated_at_ms)
    VALUES (?, ?, ?, ?) ON CONFLICT(router_turn_id) DO NOTHING
  `).run(task.id, task.userMessageId, Number(allowFallback), now)
}

export function recordDecision(db: DatabaseSync, task: TurnV2, action: string, now: number, target?: TurnV2, result?: object) {
  const { changes } = db.prepare(`
    UPDATE router_decisions SET phase = 'committed', committed_action = ?, target_turn_id = ?,
      target_generation = ?, action_result_json = ?, updated_at_ms = ?
    WHERE router_turn_id = ? AND origin_user_message_id = ? AND phase = 'pending'
  `).run(action, target?.id ?? null, target?.generation ?? null, result ? JSON.stringify(result) : null,
    now, task.id, task.userMessageId)
  if (changes !== 1) throw new Error('Router 决策已变更')
}

export function failDecision(db: DatabaseSync, task: TurnV2, now: number, metadata?: object) {
  if (metadata) {
    db.prepare("UPDATE router_decisions SET phase = 'failed', action_result_json = ?, updated_at_ms = ? WHERE router_turn_id = ? AND phase = 'pending'")
      .run(JSON.stringify(metadata), now, task.id)
    return
  }
  db.prepare("UPDATE router_decisions SET phase = 'failed', updated_at_ms = ? WHERE router_turn_id = ? AND phase = 'pending'")
    .run(now, task.id)
}


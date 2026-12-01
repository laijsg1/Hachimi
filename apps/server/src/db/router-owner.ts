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


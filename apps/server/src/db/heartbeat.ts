import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { settleContextEntry } from './context-archive.ts'
import { transaction } from './database.ts'
import { insertOutbox } from './outbox.ts'
import { readState, saveState } from './runtime-state.ts'
import { insertMessage } from './sessions.ts'

const key = 'heartbeat.state'
const preferenceKey = 'heartbeat.user_enabled'
const stateSchema = z.strictObject({
  day: z.string(),
  calls: z.int().nonnegative(),
  errors: z.int().nonnegative(),
  paused: z.boolean(),
  pauseReason: z.string().optional(),
  lastCheckAtMs: z.int().nonnegative(),
  lastCheck: z.enum(['quiet_hours', 'no_tasks', 'no_session', 'daily_limit', 'running', 'silent', 'notified', 'error', 'paused']),
})
export type HeartbeatState = z.infer<typeof stateSchema>

export function readHeartbeatState(db: DatabaseSync) {
  const value = readState(db, key)
  if (typeof value === 'string') return stateSchema.parse(JSON.parse(value))
}

export function saveHeartbeatState(db: DatabaseSync, state: HeartbeatState) {
  saveState(db, key, JSON.stringify(state))
}

export function recordHeartbeatNotice(db: DatabaseSync, sessionId: string, text: string, now: number, state: HeartbeatState) {
  return transaction(db, () => {
    saveHeartbeatState(db, state)
    const message = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant', text, attachments: [], createdAtMs: now,
    })
    settleContextEntry(db, sessionId, message.id, now, 'heartbeat')
    insertOutbox(db, {
      kind: 'heartbeat', sessionId, dedupeKey: message.id, now,
      payload: { messageId: message.id },
    })
    return message
  })
}

export function readHeartbeatPreference(db: DatabaseSync) {
  return readState(db, preferenceKey) !== 'false'
}

export function saveHeartbeatPreference(db: DatabaseSync, enabled: boolean) {
  saveState(db, preferenceKey, String(enabled))
}

export function readHeartbeatTasks(db: DatabaseSync) {
  const value = readState(db, 'heartbeat.tasks')
  if (typeof value === 'string') return z.array(z.string()).parse(JSON.parse(value))
}

export function saveHeartbeatTasks(db: DatabaseSync, tasks: string[]) {
  saveState(db, 'heartbeat.tasks', JSON.stringify(tasks))
}

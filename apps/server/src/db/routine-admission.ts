import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Routine } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { insertTask, storeTurnInput } from './primary-tasks.ts'
import { advanceRoutine, findRoutine, routineRunFrom } from './routines.ts'
import { insertTimelineMessage } from './sessions.ts'
import { memoryRevision } from './workbench-state.ts'

type Trigger = { kind: 'scheduled'; slot: number; next: (routine: Routine) => number } | { kind: 'manual'; key: string }

export function admitRoutine(db: DatabaseSync, sessionId: string, id: string, trigger: Trigger, epoch: string, now: number) {
  return transaction(db, () => {
    const routine = findRoutine(db, sessionId, id)
    if (!routine) return
    const manual = trigger.kind === 'manual'
    const existing = manual
      ? db.prepare('SELECT * FROM routine_runs WHERE routine_id = ? AND idempotency_key = ?').get(id, trigger.key)
      : db.prepare('SELECT * FROM routine_runs WHERE routine_id = ? AND scheduled_at_ms = ?').get(id, trigger.slot)
    if (manual && existing) return { run: routineRunFrom(existing), created: false } as const
    if (routine.deletedAtMs !== null) return
    if (trigger.kind === 'scheduled') {
      if (trigger.slot > now || trigger.slot !== routine.nextRunAtMs || !routine.enabled) return
      if (!advanceRoutine(db, id, trigger.slot, trigger.next(routine))) return
      if (existing) return
    }

    const busy = db.prepare("SELECT 1 FROM routine_runs WHERE routine_id = ? AND status IN ('queued', 'running')").get(id)
    const runId = randomUUID()
    const task = busy ? undefined : createRoutineTask(db, routine, epoch, now, manual)
    const row = db.prepare(`
      INSERT INTO routine_runs(id, routine_id, trigger_kind, scheduled_at_ms, idempotency_key, turn_id,
        message_id, status, skip_reason, created_at_ms, ended_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `).get(runId, id, trigger.kind, manual ? null : trigger.slot, manual ? trigger.key : null, task?.turn.id ?? null,
      task?.message.id ?? null, busy ? 'skipped' : 'queued', busy ? 'routine_busy' : null, now, busy ? now : null)
    if (!row) throw new Error('无法记录例程运行')
    if (task) db.prepare('UPDATE routines SET last_run_at_ms = ? WHERE id = ?').run(now, id)
    return { run: routineRunFrom(row), created: true, task } as const
  })
}

function createRoutineTask(db: DatabaseSync, routine: Routine, epoch: string, now: number, manual: boolean) {
  const { sessionId } = routine
  const turnId = randomUUID()
  const messageId = randomUUID()
  const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
    .get(sessionId)?.seq) + 1
  const turn = insertTask(db, {
    id: turnId, sessionId, userMessageId: messageId, source: 'routine', title: routine.name,
    inputWatermarkSeq: watermark, memoryRevision: memoryRevision(db), runEpoch: epoch, now,
  })
  const message = insertTimelineMessage(db, {
    id: messageId, sessionId, turnId, role: 'system', kind: 'system_notice', localId: null,
    text: (manual ? '手动试跑例程 · ' : '定时触发例程 · ') + routine.name, createdAtMs: now, attachments: [],
  })
  storeTurnInput(db, turn, { instruction: routine.prompt, attachmentIds: [] })
  return { turn, message }
}

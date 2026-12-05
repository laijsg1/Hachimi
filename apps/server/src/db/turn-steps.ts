import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { turnStepSchema } from '@hachimi/protocol'
import { z } from 'zod'

const checkpoint = z.object({
  steps: z.array(turnStepSchema), activeSeq: z.int().nonnegative(), truncatedCount: z.int().nonnegative(),
})

// Each checkpoint includes its cancelled predecessors, so queued successors can recover it before launch.
export function readTurnSteps(db: DatabaseSync, turnId: string) {
  const row = db.prepare(`
    WITH RECURSIVE parents(id, parent_turn_id, steps_json) AS (
      SELECT id, parent_turn_id, steps_json FROM turns WHERE id=?
      UNION ALL SELECT t.id, t.parent_turn_id, t.steps_json FROM turns t JOIN parents p ON t.id=p.parent_turn_id
      WHERE p.steps_json IS NULL
    ) SELECT steps_json FROM parents WHERE steps_json IS NOT NULL LIMIT 1
  `).get(turnId)
  return typeof row?.steps_json === 'string' ? checkpoint.parse(JSON.parse(row.steps_json))
    : { steps: [], activeSeq: 0, truncatedCount: 0 }
}

export function saveTurnSteps(db: DatabaseSync, task: Pick<TurnV2, 'id' | 'generation' | 'runEpoch'>, state: z.infer<typeof checkpoint>) {
  db.prepare('UPDATE turns SET steps_json=? WHERE id=? AND generation=? AND run_epoch=?')
    .run(JSON.stringify(state), task.id, task.generation, task.runEpoch)
}

export function streamingTasks(db: DatabaseSync, sessionId: string) {
  return db.prepare(`SELECT t.id, t.generation, t.user_message_id FROM turns t JOIN turn_inputs i ON i.turn_id=t.id
    WHERE t.session_id=? AND t.source='worker' AND coalesce(i.operation_kind,'message') <> 'compact'
    AND (t.execution_status IN ('running','cancelling') OR (t.execution_status='queued' AND t.parent_turn_id IS NOT NULL))`)
    .all(sessionId)
}

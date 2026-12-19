import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { turnStepSchema } from '@hachimi/protocol'
import { z } from 'zod'

const lastDraftSchema = z.object({
  turnId: z.string().min(1),
  text: z.string(),
})

const checkpoint = z.object({
  steps: z.array(turnStepSchema),
  activeSeq: z.int().nonnegative(),
  truncatedCount: z.int().nonnegative(),
  lastDraft: lastDraftSchema.optional(),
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
  if (typeof row?.steps_json !== 'string') return { steps: [], activeSeq: 0, truncatedCount: 0 }
  const parsed = checkpoint.parse(JSON.parse(row.steps_json))
  return { steps: parsed.steps, activeSeq: parsed.activeSeq, truncatedCount: parsed.truncatedCount }
}

// Read turn-owned draft ONLY from the exact target turn row (never walking ancestor rows).
export function readDirectTurnDraft(db: DatabaseSync, turnId: string): { turnId: string; text: string } | undefined {
  const row = db.prepare('SELECT steps_json FROM turns WHERE id=?').get(turnId)
  if (typeof row?.steps_json !== 'string') return undefined
  try {
    const parsed = checkpoint.safeParse(JSON.parse(row.steps_json))
    if (!parsed.success || !parsed.data.lastDraft) return undefined
    if (parsed.data.lastDraft.turnId !== turnId || !parsed.data.lastDraft.text.trim()) return undefined
    return parsed.data.lastDraft
  } catch {
    return undefined
  }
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

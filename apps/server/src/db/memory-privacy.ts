import type { TurnV2 } from '@hachimi/protocol'
import { memoryV2Version } from './migration-memory-v2.ts'
import type { DatabaseSync } from 'node:sqlite'

// A tool result can expose a handle newer than the prompt's memory watermark.
export function hasExternalForget(db: DatabaseSync, admittedPrivacy: number, homeScope: string, bindingMemoryRevision: number) {
  return Boolean(db.prepare(`SELECT 1 FROM memory_events WHERE op='forget' AND revision>?
    AND (author_scope IS NULL OR author_scope<>?)
    AND (min_created_revision IS NULL OR min_created_revision<=? OR EXISTS (
      WITH RECURSIVE family(id) AS (
        SELECT memory_events.item_id UNION ALL SELECT m.id FROM memory_items m JOIN family f ON m.superseded_by_id=f.id
      ) SELECT 1 FROM memory_events own WHERE own.author_scope=? AND own.op IN ('add','replace')
        AND coalesce(own.successor_id,own.item_id) IN family
    )) LIMIT 1`).get(admittedPrivacy, homeScope, bindingMemoryRevision, homeScope))
}

export function turnForgotMemory(db: DatabaseSync, scope: string, turnId: string) {
  return Boolean(db.prepare("SELECT 1 FROM memory_events WHERE op='forget' AND author_scope=? AND author_turn_id=? LIMIT 1")
    .get(scope, turnId))
}

// Check again under the business settlement transaction: the executor may
// already have released its watcher while the gateway is sealing reports.
export function deliveryExternallyForgotten(db: DatabaseSync, task: TurnV2) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < memoryV2Version) return false
  const row = db.prepare(`SELECT d.home_scope, coalesce(json_extract(d.target_json,'$.privacy'),
    json_extract(d.target_json,'$.projection.privacy')) AS privacy,
    coalesce(json_extract(d.target_json,'$.revision'),json_extract(d.target_json,'$.memory')) AS revision,
    EXISTS(SELECT 1 FROM session_deliveries prior WHERE prior.home_scope=d.home_scope AND prior.state='committed') AS warm
    FROM session_deliveries d WHERE turn_id=? AND generation=? AND run_epoch=? AND state='sending'`)
    .get(task.id, task.generation, task.runEpoch)
  return typeof row?.privacy === 'number' && hasExternalForget(db, row.privacy, String(row.home_scope),
    row.warm ? Number(row.revision) : Number.MAX_SAFE_INTEGER)
}

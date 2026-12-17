import type { TurnV2 } from '@hachimi/protocol'
import { workerMemoryPrivacyRevision } from './memory-items.ts'
import { memoryV2Version } from './migration-memory-v2.ts'
import { readState } from './runtime-state.ts'
import type { DatabaseSync } from 'node:sqlite'

// A tool result can expose a handle newer than the prompt's memory watermark.
export function hasExternalForget(db: DatabaseSync, admittedPrivacy: number, homeScope: string, bindingMemoryRevision: number) {
  const sweepPrivacy = Number(readState(db, 'chat_forget_sweep_privacy_revision') ?? 0)
  if (sweepPrivacy > admittedPrivacy) return true
  return Boolean(db.prepare(`WITH exposure(rev) AS (
      SELECT nullif($revision,$cold) UNION ALL
      SELECT coalesce(json_extract(target_json,'$.revision'),json_extract(target_json,'$.memory'))
      FROM session_deliveries WHERE home_scope=$scope AND
        (state IN ('sending','committed','unknown') OR ($revision=$cold AND state='prepared'))
    ) SELECT 1 FROM memory_events e WHERE op='forget' AND revision>$privacy
      AND (author_scope IS NULL OR author_scope<>$scope)
      AND (min_created_revision IS NULL OR EXISTS (
        WITH RECURSIVE family(id) AS (
          SELECT e.item_id UNION SELECT m.id FROM memory_items m JOIN family f ON m.superseded_by_id=f.id
        ) SELECT 1 FROM family JOIN memory_items m USING(id) WHERE EXISTS (
          SELECT 1 FROM exposure WHERE coalesce(rev,e.revision-1) BETWEEN m.created_revision AND m.retired_revision-1
        ) OR EXISTS (SELECT 1 FROM memory_events own WHERE own.author_scope=$scope AND own.op IN ('add','replace')
          AND coalesce(own.successor_id,own.item_id)=m.id)
      )) LIMIT 1`).get({ revision: bindingMemoryRevision, cold: Number.MAX_SAFE_INTEGER, scope: homeScope, privacy: admittedPrivacy }))
}

export function turnForgotMemory(db: DatabaseSync, scope: string, turnId: string) {
  return Boolean(db.prepare("SELECT 1 FROM memory_events WHERE op='forget' AND author_scope=? AND author_turn_id=? LIMIT 1")
    .get(scope, turnId))
}

export function recordStatelessRouterPrompt(db: DatabaseSync, task: TurnV2) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < memoryV2Version) return
  db.prepare('INSERT OR REPLACE INTO stateless_router_prompts(turn_id,generation,run_epoch,privacy) VALUES(?,?,?,?)')
    .run(task.id, task.generation, task.runEpoch, workerMemoryPrivacyRevision(db))
}

// Check again under the business settlement transaction: the executor may
// already have released its watcher while the gateway is sealing reports.
export function deliveryExternallyForgotten(db: DatabaseSync, task: TurnV2) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < memoryV2Version) return false
  if (task.source === 'router') {
    const prompt = db.prepare('SELECT privacy FROM stateless_router_prompts WHERE turn_id=? AND generation=? AND run_epoch=?')
      .get(task.id, task.generation, task.runEpoch)
    if (typeof prompt?.privacy === 'number') return hasExternalForget(db, prompt.privacy, task.id, task.memoryRevision)
  }
  const row = db.prepare(`SELECT d.home_scope, coalesce(json_extract(d.target_json,'$.privacy'),
    json_extract(d.target_json,'$.projection.privacy')) AS privacy,
    coalesce(json_extract(d.target_json,'$.revision'),json_extract(d.target_json,'$.memory')) AS revision,
    EXISTS(SELECT 1 FROM session_deliveries prior WHERE prior.home_scope=d.home_scope AND prior.state='committed') AS warm
    FROM session_deliveries d WHERE turn_id=? AND generation=? AND run_epoch=? AND state='sending'`)
    .get(task.id, task.generation, task.runEpoch)
  return typeof row?.privacy === 'number' && hasExternalForget(db, row.privacy, String(row.home_scope),
    row.warm ? Number(row.revision) : Number.MAX_SAFE_INTEGER)
}

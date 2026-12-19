import type { DatabaseSync } from 'node:sqlite'
import { memoryKey } from '../memory-format.ts'
import type { MemoryFact } from '../memory-format.ts'
import { workerMemoryAt } from './memory-items.ts'
import { memoryTiersSchemaAvailable } from './migration-memory-tiers.ts'

// A committed prompt reconciles the HOME to its target snapshot. Only the
// writes made during that delivery can still be ahead of that snapshot.
export function overlaySelfMemory(db: DatabaseSync, known: Set<string>, scope: string, revision: number, sendingDelivery?: string) {
  const delivery = sendingDelivery
    ? db.prepare("SELECT rowid,id,turn_id FROM session_deliveries WHERE home_scope=? AND id=? AND state='sending'").get(scope, sendingDelivery)
    : db.prepare(`SELECT d.rowid,d.id,d.turn_id FROM session_deliveries d JOIN turns t ON t.id=d.turn_id AND t.generation=d.generation
        WHERE d.home_scope=? AND d.state='committed' AND t.execution_status='completed' ORDER BY d.rowid DESC LIMIT 1`).get(scope)
  if (!delivery) return known
  const tierCols = memoryTiersSchemaAvailable(db)
    ? ", coalesce(old.tier, 'core') AS originalTier, coalesce(next.tier, 'core') AS successorTier"
    : ", 'core' AS originalTier, 'core' AS successorTier"
  const events = db.prepare(`SELECT e.op, old.handle AS original, next.handle AS successor${tierCols} FROM memory_events e
    JOIN memory_items old ON old.id=e.item_id LEFT JOIN memory_items next ON next.id=e.successor_id
    WHERE e.author_scope=? AND e.author_kind=? AND e.revision>? AND ((e.author_delivery_id=? AND (e.author_turn_id IS NULL OR e.author_turn_id=?)) OR
      (e.author_delivery_id IS NULL AND e.author_kind='router' AND e.author_turn_id=? AND
       (SELECT count(*) FROM session_deliveries WHERE turn_id=e.author_turn_id AND home_scope=e.author_scope)=1))
    ORDER BY e.revision,e.id`).all(scope, sendingDelivery ? 'router' : 'thread', revision, Number(delivery.rowid), String(delivery.turn_id), String(delivery.turn_id))
  for (const row of events) {
    if (typeof row.original !== 'string') continue
    if (row.op === 'add') {
      if (row.originalTier === 'core') known.add(row.original)
    } else {
      known.delete(row.original)
    }
    if (typeof row.successor === 'string' && row.successorTier === 'core') {
      known.add(row.successor)
    }
  }
  return known
}

export function memoryChanges(db: DatabaseSync, known: Set<string>, target: readonly MemoryFact[]) {
  const coreTarget = target.filter((f) => f.tier !== 'archival')
  const desired = new Set(coreTarget.map(memoryKey))
  const added = new Map(coreTarget.filter(f => !known.has(memoryKey(f))).map(f => [memoryKey(f), f]))
  const replaced = new Map<string, string[]>()
  const removed: string[] = []
  const successors = db.prepare(`WITH RECURSIVE chain(id,handle,next) AS (
    SELECT id,handle,superseded_by_id FROM memory_items WHERE handle=?
    UNION ALL SELECT m.id,m.handle,m.superseded_by_id FROM memory_items m JOIN chain c ON c.next=m.id
  ) SELECT handle FROM chain`)
  for (const old of known) {
    if (desired.has(old)) continue
    const successor = successors.all(old).map(r => String(r.handle)).find(h => added.has(h))
    if (successor) replaced.set(successor, [...replaced.get(successor) ?? [], old])
    else removed.push('- [' + old + ']')
  }
  return [...removed, ...Array.from(added, ([key, f]) => {
    const parents = replaced.get(key)
    return (parents ? '~ [' + parents.join(', ') + ' -> ' : '+ [') + key + '] ' + f.content
  })]
}

export function workerMemoryChanges(db: DatabaseSync, scope: string, committed: number, effective: number) {
  const known = overlaySelfMemory(db, new Set(workerMemoryAt(db, committed).map(memoryKey)), scope, committed)
  const target = workerMemoryAt(db, effective)
  return memoryChanges(db, known, target)
}

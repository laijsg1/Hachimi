import type { DatabaseSync } from 'node:sqlite'

// Both callers already hold the write transaction that allocates revision.
export function forgetMemoryChain(db: DatabaseSync, id: string, revision: number, now: number) {
  return db.prepare(`
    WITH RECURSIVE successors(id, next) AS (
      SELECT id, superseded_by_id FROM memory_items WHERE id = ?
      UNION
      SELECT m.id, m.superseded_by_id FROM memory_items m JOIN successors s ON m.id = s.next
    ), head(id) AS (
      SELECT id FROM successors WHERE next IS NULL
    ), family(id) AS (
      SELECT id FROM head
      UNION
      SELECT m.id FROM memory_items m JOIN family f ON m.superseded_by_id = f.id
    )
    UPDATE memory_items SET status = 'forgotten', content = '[forgotten]', updated_at_ms = ?,
      retired_revision = CASE WHEN id IN head THEN ? ELSE retired_revision END
    WHERE id IN family AND EXISTS (
      SELECT 1 FROM memory_items WHERE id IN family AND (status <> 'forgotten' OR content <> '[forgotten]')
    )
  `).run(id, now, revision).changes
}

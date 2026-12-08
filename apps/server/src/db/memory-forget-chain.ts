import type { DatabaseSync } from 'node:sqlite'
import type { MemoryBucket } from '../memory-format.ts'

// Both callers already hold the write transaction that allocates revision.
export function forgetMemoryChain(db: DatabaseSync, id: string, revision: number, now: number, snapshotRevision?: number) {
  const rows = db.prepare(`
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
      retired_revision = coalesce(retired_revision, ?)
    WHERE id IN family AND NOT EXISTS (
      SELECT 1 FROM memory_items WHERE id IN head AND (created_revision > ? OR retired_revision > ?)
    ) AND EXISTS (
      SELECT 1 FROM memory_items WHERE id IN family AND (status <> 'forgotten' OR content <> '[forgotten]')
    )
    RETURNING id,bucket,superseded_by_id,created_revision
  `).all(id, now, revision, snapshotRevision ?? null, snapshotRevision ?? null)
  const head = rows.find(row => row.superseded_by_id === null)
  if (!head) return
  return { headId: String(head.id), bucket: head.bucket as MemoryBucket, count: rows.length, minRevision: rows.reduce((min, r) => Math.min(min, Number(r.created_revision)), Infinity) }
}

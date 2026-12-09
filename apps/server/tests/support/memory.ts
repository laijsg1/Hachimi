import type { openDatabase } from '../../src/db/database.ts'
import { memoryRevision } from '../../src/db/memory-items.ts'
import { commitMemoryEdits } from '../../src/db/memory-write.ts'
import type { MemoryEdit } from '../../src/db/memory-write.ts'

export function seedMemoryEdits(db: ReturnType<typeof openDatabase>, now: number, sourceText: string, edits: MemoryEdit[]) {
  const source = db.prepare(`SELECT m.id,m.session_id FROM memory_distillation q JOIN messages m
    ON m.id=q.source_user_message_id WHERE m.text=?`).get(sourceText)
  if (!source) throw new Error('Missing authenticated fixture message')
  commitMemoryEdits(db, edits, { author: { kind: 'reviewer', sessionId: String(source.session_id), sourceMessageId: String(source.id) },
    snapshotRevision: memoryRevision(db), now, redact: text => text })
}

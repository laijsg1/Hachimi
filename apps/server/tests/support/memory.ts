import type { openDatabase } from '../../src/db/database.ts'
import { distillNextMemory } from '../../src/db/memory-items.ts'
import { memoryOperation } from '../../src/services/memory-distiller.ts'

export function drainMemory(db: ReturnType<typeof openDatabase>, now: number) {
  while (distillNextMemory(db, memoryOperation, now)) {}
}

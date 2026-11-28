import { expect } from 'vitest'
import type { openDatabase } from '../../src/db/database.ts'
import { commitPendingMemory, readPendingMemory } from '../../src/db/memory-items.ts'
import type { MemoryOperation } from '../../src/db/memory-items.ts'

export function drainMemory(db: ReturnType<typeof openDatabase>, now: number, sourceText: string, operations: MemoryOperation[]) {
  let matched = false
  for (let next = readPendingMemory(db); next; next = readPendingMemory(db)) {
    const isSource = next.text === sourceText
    expect(commitPendingMemory(db, next, isSource ? operations : [], now).status).toBe('processed')
    matched ||= isSource
  }
  expect(matched).toBe(true)
}

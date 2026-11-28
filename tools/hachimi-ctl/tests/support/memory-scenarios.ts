import type { MemoryCategory } from '@hachimi/protocol'

type Fact = { op: 'upsert'; category: MemoryCategory; factKey: string; content: string; replacesKey?: string }
type Forget = { op: 'forget'; targetKeys: string[] }
type DataCheck = { contains?: string[]; excludes?: string[] }

export function memoryTriage(startsWith: string, decision: 'skip' | 'distill', check: DataCheck = {}) {
  return { channel: 'memory_triage', model: 'gemini-4-hydrogen', startsWith, steps: [{ type: 'memory_reply', decision, ...check }] }
}

export function memoryExtraction(startsWith: string, operations: Array<Fact | Forget>, check: DataCheck = {}) {
  return { channel: 'memory_extract', model: 'gemini-4-neon', startsWith, steps: [{ type: 'memory_reply', operations, ...check }] }
}

export function remember(startsWith: string, category: MemoryCategory, factKey: string, content: string, replacesKey?: string) {
  return [memoryTriage(startsWith, 'distill'), memoryExtraction(startsWith, [{ op: 'upsert', category, factKey, content, replacesKey }])]
}

export function forget(startsWith: string, ...targetKeys: string[]) {
  return [memoryTriage(startsWith, 'distill'), memoryExtraction(startsWith, [{ op: 'forget', targetKeys }])]
}

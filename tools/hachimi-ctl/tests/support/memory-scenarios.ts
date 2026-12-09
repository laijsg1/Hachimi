import type { MemoryCategory } from '@hachimi/protocol'

type Check = { contains?: string[]; excludes?: string[] }
export function memoryTriage(startsWith: string, decision: 'skip' | 'distill', check: Check = {}) {
  return { channel: 'memory_triage', model: 'gemini-4-hydrogen', startsWith, steps: [{ type: 'memory_reply', decision, ...check }] }
}
export function memoryExtraction(startsWith: string, operations: object[], check: Check = {}) {
  return { channel: 'memory_extract', model: 'gemini-4-neon', startsWith, steps: [{ type: 'memory_reply', operations, ...check }] }
}
export function remember(text: string, category: MemoryCategory, factKey: string, content: string, replaces?: string) {
  const bucket = category === 'ongoing_fact' ? 'memory' : 'user'
  return [memoryTriage(text, 'distill'), memoryExtraction(text, [{
    op: replaces ? 'replace' : 'add', bucket, category, factKey, content, ...(replaces && { targets: [replaces] }),
  }])]
}
export function forget(text: string, bucket: 'memory' | 'user', target: string) {
  return [memoryTriage(text, 'distill'), memoryExtraction(text, [{ op: 'forget', bucket, targets: [target] }])]
}

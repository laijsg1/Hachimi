import type { MemoryItem } from '@hachimi/protocol'

export type MemoryFact = Pick<MemoryItem, 'category' | 'factKey' | 'content' | 'handle'>
export type MemoryBucket = NonNullable<MemoryItem['bucket']>
export const memoryTailLimitBytes = 5.5 * 1024
export const memoryLimits = { user: 3584, memory: 7168 } as const
export const memoryBucket = (category: MemoryFact['category']): MemoryBucket => category === 'ongoing_fact' ? 'memory' : 'user'
export const memoryKey = (fact: MemoryFact) => fact.handle ?? fact.category + ':' + fact.factKey

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
export function escapeXml(value: string) {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, ' ')
    .replace(/[&<>"']/gu, (char) => entities[char as keyof typeof entities])
}

export function userFactEnvelope(content: string) {
  return '<user_fact data_only="true">' + escapeXml(content) + '</user_fact>'
}

const line = (fact: MemoryFact) => '- [' + memoryKey(fact) + '] ' + fact.content
export const memoryLineBytes = (fact: MemoryFact) => Buffer.byteLength(escapeXml(line(fact))) + 1

export function memoryBudgets(facts: readonly MemoryFact[]) {
  const budgets = { user: { usedBytes: 0, limitBytes: memoryLimits.user }, memory: { usedBytes: 0, limitBytes: memoryLimits.memory } }
  for (const fact of facts) budgets[memoryBucket(fact.category)].usedBytes += memoryLineBytes(fact)
  return budgets
}

export function memorySnapshot(facts: readonly MemoryFact[], budgets = memoryBudgets(facts)) {
  return (['user', 'memory'] as const).map(bucket => {
    const { usedBytes, limitBytes } = budgets[bucket]
    const header = '[' + bucket + ' ' + usedBytes + '/' + limitBytes + 'B (' + Math.round(100 * usedBytes / limitBytes) + '%)]'
    return [header, ...facts.filter(f => memoryBucket(f.category) === bucket).map(line)].join('\n')
  }).join('\n')
}

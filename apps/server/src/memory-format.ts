import type { MemoryItem } from '@hachimi/protocol'

export type MemoryTier = 'core' | 'archival'
export type MemoryFact = Pick<MemoryItem, 'category' | 'factKey' | 'content' | 'handle'> & { tier?: MemoryTier }
export type ActiveMemoryItem = MemoryItem & { tier: MemoryTier }
export type MemoryBucket = NonNullable<MemoryItem['bucket']>

export const memoryTailLimitBytes = 5.5 * 1024
export const memoryLimits = { user: 3584, memory: 7168 } as const
export const archivalMemoryLimits = { maxBytes: 16 * 1024, maxItems: 64 } as const

export type ArchivalBudget = {
  usedBytes: number
  limitBytes: number
  usedItems: number
  limitItems: number
}

export type TieredMemoryBudgets = {
  user: { usedBytes: number; limitBytes: number }
  memory: { usedBytes: number; limitBytes: number }
  archival: ArchivalBudget
}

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

/** Formats a single memory line annotated with its tier for Dream/Reviewer/Radar inspection. */
export function formatMemoryFactWithTier(fact: MemoryFact): string {
  return `- [${memoryKey(fact)}] (${fact.tier ?? 'core'}) ${fact.content}`
}

/** Computes Core-only budgets (`user <= 3584 B`, `memory <= 7168 B`), excluding archival items. */
export function memoryBudgets(facts: readonly MemoryFact[]) {
  const budgets = { user: { usedBytes: 0, limitBytes: memoryLimits.user }, memory: { usedBytes: 0, limitBytes: memoryLimits.memory } }
  for (const fact of facts) {
    if (fact.tier === 'archival') continue
    budgets[memoryBucket(fact.category)].usedBytes += memoryLineBytes(fact)
  }
  return budgets
}

/** Computes independent Core (`user`, `memory`) and Archival (`<= 16384 B`, `<= 64` items) budgets. */
export function tieredMemoryBudgets(facts: readonly MemoryFact[]): TieredMemoryBudgets {
  const core = memoryBudgets(facts)
  let archivalUsedBytes = 0
  let archivalUsedItems = 0
  for (const fact of facts) {
    if (fact.tier !== 'archival') continue
    archivalUsedBytes += memoryLineBytes(fact)
    archivalUsedItems += 1
  }
  return {
    user: core.user,
    memory: core.memory,
    archival: {
      usedBytes: archivalUsedBytes,
      limitBytes: archivalMemoryLimits.maxBytes,
      usedItems: archivalUsedItems,
      limitItems: archivalMemoryLimits.maxItems,
    },
  }
}

/** Renders Core-only resident prompt snapshot (`user` + `memory` buckets). */
export function memorySnapshot(
  facts: readonly MemoryFact[],
  budgets: { user: { usedBytes: number; limitBytes: number }; memory: { usedBytes: number; limitBytes: number } } = memoryBudgets(facts),
) {
  const coreFacts = facts.filter((fact) => fact.tier !== 'archival')
  return (['user', 'memory'] as const).map(bucket => {
    const { usedBytes, limitBytes } = budgets[bucket]
    const header = '[' + bucket + ' ' + usedBytes + '/' + limitBytes + 'B (' + Math.round(100 * usedBytes / limitBytes) + '%)]'
    return [header, ...coreFacts.filter(f => memoryBucket(f.category) === bucket).map(line)].join('\n')
  }).join('\n')
}

/** Renders Core + optional `[archival ...]` snapshot for Reviewer and Dream prompts. */
export function tieredMemorySnapshot(
  facts: readonly MemoryFact[],
  budgets: TieredMemoryBudgets = tieredMemoryBudgets(facts),
  options?: { showEmptyArchival?: boolean },
): string {
  const core = memorySnapshot(facts, budgets)
  const archivalFacts = facts.filter((fact) => fact.tier === 'archival')
  if (archivalFacts.length === 0 && !options?.showEmptyArchival) {
    return core
  }
  const { usedBytes, limitBytes, usedItems, limitItems } = budgets.archival
  const archivalHeader = `[archival ${usedBytes}/${limitBytes}B (${usedItems}/${limitItems} items)]`
  return core + '\n' + [archivalHeader, ...archivalFacts.map(line)].join('\n')
}

import { memoryBudgets, memoryLineBytes, memorySnapshot, userFactEnvelope } from './memory-format.ts'
import type { MemoryFact as Fact } from './memory-format.ts'

const priority = { response_style: 0, user_profile: 1, preference: 2, ongoing_fact: 3 }
export const routerSeedMemoryFullTextBytes = 12 * 1024

export function memoryIdentity({ category, factKey }: Fact) {
  return { category, factKey }
}

export function routerSeedMemory(facts: readonly Fact[]) {
  const memory: Fact[] = []
  const memoryIndex: ReturnType<typeof memoryIdentity>[] = []
  const budgets = memoryBudgets(facts)
  let remaining = routerSeedMemoryFullTextBytes - Buffer.byteLength(userFactEnvelope(memorySnapshot([], budgets)))
  const sorted = facts.toSorted((a, b) => priority[a.category] - priority[b.category]
    || Buffer.compare(Buffer.from(a.factKey), Buffer.from(b.factKey)))
  for (const fact of sorted) {
    const bytes = memoryLineBytes(fact)
    if (bytes <= remaining) {
      memory.push(fact)
      remaining -= bytes
    } else memoryIndex.push(memoryIdentity(fact))
  }
  return { memory, memoryIndex, budgets }
}

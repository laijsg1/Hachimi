import { mcpToolBytes } from '@hachimi/protocol'
import type { McpToolDefinition } from '@hachimi/protocol'

export const defaultBrokerToolBudget = 48_000

export function measureToolBudget(tools: readonly McpToolDefinition[], limit: number) {
  return { bytes: tools.reduce((total, tool) => total + mcpToolBytes(tool), 0), limit }
}

type ToolGroup = { account: { id: string; label: string }; tools: readonly McpToolDefinition[] }

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

function keywords(text: string) {
  const words = text.normalize('NFKC').replace(/([a-z0-9])([A-Z])/gu, '$1 $2').toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? []
  return new Set(words.flatMap((word) => [...segmenter.segment(word)].map(({ segment }) => segment))
    .filter((word) => word.length >= 2))
}

export function selectBrokerTools(groups: readonly ToolGroup[], extras: readonly (readonly McpToolDefinition[])[], message: string,
  limit: number, lastUsed: (accountId: string, name: string) => number) {
  let bytes = 0
  function fits(tool: McpToolDefinition) {
    const size = mcpToolBytes(tool)
    if (bytes + size > limit) return false
    bytes += size
    return true
  }
  const extraTools = extras.map((tools) => new Set(tools.filter(fits).map(({ name }) => name)))
  const serverLimit = 32 - extraTools.filter((tools) => tools.size).length
  const terms = keywords(message)
  const ranked = groups.flatMap(({ account, tools }) => tools.map((tool) => {
    const name = keywords(tool.name + ' ' + account.label)
    const description = keywords(tool.description ?? '')
    let score = 0
    for (const term of terms) score += name.has(term) ? 3 : Number(description.has(term))
    return { accountId: account.id, tool, score, recent: lastUsed(account.id, tool.name) }
  })).sort((a, b) => b.score - a.score || b.recent - a.recent)

  const selected = new Map<string, Set<string>>()
  for (const { accountId, tool } of ranked) {
    const names = selected.get(accountId)
    if ((!names && selected.size >= serverLimit) || !fits(tool)) continue
    if (names) names.add(tool.name)
    else selected.set(accountId, new Set([tool.name]))
  }
  return { selected, extraTools, budget: { bytes, limit } }
}

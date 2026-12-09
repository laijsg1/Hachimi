// Kept for the frozen `tool-budget` eval suite and read-only `connectorBudget` protocol telemetry; no longer used for runtime mounting.
import type { UsageContext } from '../model-usage-types.ts'
import { mcpToolBytes } from '@hachimi/protocol'
import type { McpToolDefinition } from '@hachimi/protocol'
import { z } from 'zod'
import { parseModelJson } from '../acp/model-json.ts'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'

export const defaultBrokerToolBudget = 48_000

export function measureToolBudget(tools: readonly McpToolDefinition[], limit: number) {
  return { bytes: tools.reduce((total, tool) => total + mcpToolBytes(tool), 0), limit }
}

export type ToolGroup = { account: { id: string; label: string }; tools: readonly McpToolDefinition[] }
export type ToolCatalogEntry = { accountId: string; accountLabel: string; name: string; description: string }
export type SelectToolsWithModel = (
  prompt: string, catalog: readonly ToolCatalogEntry[], signal: AbortSignal,
) => Promise<readonly string[] | undefined>

function keywords(text: string) {
  const normalized = text.normalize('NFKC').replace(/([a-z0-9])([A-Z])/gu, '$1 $2').toLowerCase()
  return new Set(normalized.match(/[\p{L}\p{N}]+/gu) ?? [])
}

function overlapScore(messageTokens: ReadonlySet<string>, accountLabel: string, tool: McpToolDefinition) {
  if (!messageTokens.size) return 0
  const nameTokens = keywords(tool.name + ' ' + accountLabel)
  const descTokens = keywords(tool.description ?? '')
  let score = 0
  for (const token of messageTokens) {
    if (token.length < 2) continue
    score += nameTokens.has(token) ? 3 : Number(descTokens.has(token))
  }
  return score
}

export function sampleCatalogEvenly(groups: readonly ToolGroup[], cap = 200): ToolCatalogEntry[] {
  const catalog: ToolCatalogEntry[] = []
  let index = 0
  while (catalog.length < cap) {
    let added = false
    for (const { account, tools } of groups) {
      const tool = tools[index]
      if (!tool) continue
      catalog.push({
        accountId: account.id,
        accountLabel: account.label,
        name: tool.name,
        description: (tool.description ?? '').slice(0, 120),
      })
      added = true
      if (catalog.length >= cap) break
    }
    if (!added) break
    index++
  }
  return catalog
}

export function hydrogenToolSelector(channel: Pick<ModelTierChannel, 'infer'>, usage: UsageContext): SelectToolsWithModel {
  return async (prompt, catalog, signal) => {
    const compact = catalog.map(({ accountLabel, name, description }) => ({ app: accountLabel, name, description }))
    const instruction = [
      'Select the minimal set of tool names from catalog needed to fulfill every required step of the user request.',
      'If no tool in catalog actually matches the requested task/domain or the request can be answered directly without calling a tool, return {"tools":[]}.',
      'Never select mutating, destructive, or outbound-sending tools for a read-only request.',
      'Reply with exactly one JSON object {"tools":["TOOL_NAME",...]} containing only exact name strings from catalog.',
    ].join(' ')
    const reply = await channel.infer('hydrogen', `${instruction}\n${JSON.stringify({ prompt, catalog: compact })}`, signal, usage, 'foreground')
    if (reply === undefined) return undefined
    const parsed = parseModelJson(reply)
    const schema = z.union([z.array(z.string()), z.object({ tools: z.array(z.string()) })]).safeParse(parsed)
    if (!schema.success) return undefined
    return Array.isArray(schema.data) ? schema.data : schema.data.tools
  }
}

export async function selectToolsWithHydrogen(
  groups: readonly ToolGroup[], message: string, signal: AbortSignal,
  selectWithModel?: SelectToolsWithModel, timeoutMs = 6000,
): Promise<ReadonlySet<string> | undefined> {
  if (!selectWithModel || !message.trim() || signal.aborted) return undefined
  const catalog = sampleCatalogEvenly(groups, 200)
  if (!catalog.length) return undefined
  const known = new Set(catalog.map(({ name }) => name))
  const timer = new AbortController()
  const timeout = setTimeout(() => timer.abort(), timeoutMs)
  const deadline = AbortSignal.any([signal, timer.signal])
  try {
    const picked = await Promise.race([
      Promise.resolve().then(() => selectWithModel(message, catalog, deadline)),
      new Promise<undefined>((resolve) => {
        deadline.addEventListener('abort', () => resolve(undefined), { once: true })
      }),
    ])
    if (!picked?.length || signal.aborted) return undefined
    const valid = new Set(picked.filter((name) => known.has(name)))
    return valid.size ? valid : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timeout)
  }
}

export async function pickBrokerTools(
  groups: readonly ToolGroup[], extras: readonly (readonly McpToolDefinition[])[],
  message: string, limit: number, signal: AbortSignal, selectWithModel?: SelectToolsWithModel,
) {
  if (!selectWithModel || !message.trim() || !groups.length) return undefined
  const totalBytes = extras.flat().reduce((sum, tool) => sum + mcpToolBytes(tool), 0)
    + groups.reduce((sum, { tools }) => sum + tools.reduce((t, tool) => t + mcpToolBytes(tool), 0), 0)
  if (totalBytes <= limit) return undefined
  return selectToolsWithHydrogen(groups, message, signal, selectWithModel)
}

export function selectBrokerTools(
  groups: readonly ToolGroup[], extras: readonly (readonly McpToolDefinition[])[], message: string,
  limit: number, lastUsed: (accountId: string, name: string) => number, preferredNames?: ReadonlySet<string>,
  reservedServers = 0,
) {
  let bytes = 0
  function fits(tool: McpToolDefinition) {
    const size = mcpToolBytes(tool)
    if (bytes + size > limit) return false
    bytes += size
    return true
  }
  const extraTools = extras.map((tools) => new Set(tools.filter(fits).map(({ name }) => name)))
  const serverLimit = Math.max(0, 32 - reservedServers - extraTools.filter((tools) => tools.size).length)
  const messageTokens = keywords(message)
  const ranked = groups.flatMap(({ account, tools }) =>
    tools
      .map((tool, order) => ({
        accountId: account.id, accountLabel: account.label, tool, order,
        preferred: Number(preferredNames?.has(tool.name) ?? false),
        overlap: overlapScore(messageTokens, account.label, tool),
        recent: lastUsed(account.id, tool.name),
      }))
      .sort((a, b) => b.preferred - a.preferred || b.overlap - a.overlap || b.recent - a.recent || a.order - b.order)
      .map((entry, appRank) => ({ ...entry, appRank })),
  ).sort((a, b) => b.preferred - a.preferred || b.overlap - a.overlap || b.recent - a.recent || a.appRank - b.appRank)

  const selected = new Map<string, Set<string>>()
  const omittedAccounts = new Set<string>()
  let omittedCount = 0
  for (const { accountId, accountLabel, tool } of ranked) {
    const names = selected.get(accountId)
    if ((!names && selected.size >= serverLimit) || !fits(tool)) {
      omittedCount++
      omittedAccounts.add(accountLabel)
      continue
    }
    if (names) names.add(tool.name)
    else selected.set(accountId, new Set([tool.name]))
  }
  return { selected, extraTools, budget: { bytes, limit }, omittedCount, omittedToolkits: [...omittedAccounts] }
}

import type { McpToolDefinition } from '@hachimi/protocol'
import { hydrogenToolSelector, selectBrokerTools } from '@hachimi/server/evals'
import type { AmbientInference } from '@hachimi/server/evals'
import type { ToolBudgetCase, ToolBudgetResult } from '../../contracts/targets.ts'

function buildToolDefinition(name: string, description: string, schemaBytes?: number): McpToolDefinition {
  const properties: Record<string, unknown> = { input: { type: 'string', description: 'Primary input value' } }
  if (schemaBytes && schemaBytes > 120) {
    properties.metadata = { type: 'string', description: 'x'.repeat(Math.max(0, schemaBytes - 120)) }
  }
  return { name, description, inputSchema: { type: 'object', properties } }
}

export async function evaluateToolBudget(channel: AmbientInference, sample: ToolBudgetCase): Promise<ToolBudgetResult> {
  const byApp = new Map<string, McpToolDefinition[]>()
  for (const item of sample.input.catalog) {
    const list = byApp.get(item.app) ?? []
    list.push(buildToolDefinition(item.name, item.description, item.schemaBytes))
    byApp.set(item.app, list)
  }
  const groups = [...byApp.entries()].map(([app, tools]) => ({ account: { id: 'eval-' + app, label: app }, tools }))
  const catalogEntries = sample.input.catalog.map((item) => ({
    accountId: 'eval-' + item.app,
    accountLabel: item.app,
    name: item.name,
    description: item.description.slice(0, 120),
  }))
  const known = new Set(catalogEntries.map(({ name }) => name))
  const selector = hydrogenToolSelector(channel)
  const signal = AbortSignal.timeout(15_000)
  let rawPicked: readonly string[] | undefined
  try {
    rawPicked = await selector(sample.input.prompt, catalogEntries, signal)
  } catch {
    rawPicked = undefined
  }
  const invalidReply = rawPicked === undefined
  const modelPicked = rawPicked === undefined ? null : [...new Set(rawPicked.filter((name) => known.has(name)))]
  const preferred = modelPicked && modelPicked.length > 0 ? new Set(modelPicked) : undefined
  const selection = selectBrokerTools(groups, [], sample.input.prompt, sample.input.budgetBytes, () => 0, preferred)
  const finalSelected = [...selection.selected.values()].flatMap((set) => [...set])
  return {
    modelPicked,
    finalSelected,
    budgetBytes: sample.input.budgetBytes,
    usedBytes: selection.budget.bytes,
    overBudget: selection.budget.bytes > sample.input.budgetBytes,
    invalidReply,
  }
}

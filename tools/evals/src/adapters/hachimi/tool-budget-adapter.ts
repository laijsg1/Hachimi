import { withObservedInference } from './observed-inference.ts'
import type { McpToolDefinition } from '@hachimi/protocol'
import { hydrogenToolSelector, measureToolBudget, pickBrokerTools, selectBrokerTools } from '@hachimi/server/evals'
import type { AmbientInference } from '@hachimi/server/evals'
import type { ToolBudgetCase, ToolBudgetResult, ToolCatalogSpec } from '../../contracts/targets.ts'

function buildToolDefinition(name: string, description: string, schemaBytes?: number): McpToolDefinition {
  const properties: Record<string, unknown> = { input: { type: 'string', description: 'Primary input value' } }
  if (schemaBytes && schemaBytes > 120) {
    properties.metadata = { type: 'string', description: 'x'.repeat(Math.max(0, schemaBytes - 120)) }
  }
  return { name, description, inputSchema: { type: 'object', properties } }
}

function buildToolGroups(catalog: readonly ToolCatalogSpec[]) {
  const byApp = new Map<string, McpToolDefinition[]>()
  for (const item of catalog) {
    const list = byApp.get(item.app) ?? []
    list.push(buildToolDefinition(item.name, item.description, item.schemaBytes))
    byApp.set(item.app, list)
  }
  return [...byApp.entries()].map(([app, tools]) => ({ account: { id: 'eval-' + app, label: app }, tools }))
}

export function measureToolBudgetCase({ input }: ToolBudgetCase) {
  return measureToolBudget(buildToolGroups(input.catalog).flatMap(({ tools }) => tools), input.budgetBytes)
}

export async function evaluateToolBudget(channel: AmbientInference, sample: ToolBudgetCase): Promise<ToolBudgetResult> {
  return withObservedInference(channel, (observed) => runEvaluateToolBudget(observed, sample))
}

async function runEvaluateToolBudget(channel: AmbientInference, sample: ToolBudgetCase): Promise<ToolBudgetResult> {
  const groups = buildToolGroups(sample.input.catalog)
  const selector = hydrogenToolSelector(channel, { role: 'micro', origin: 'broker_tool_select' })
  const signal = AbortSignal.timeout(15_000)
  const { prompt, budgetBytes } = sample.input
  let visibleCatalog: string[] = []
  let validReply = false
  const preferred = await pickBrokerTools(groups, [], prompt, budgetBytes, signal, async (message, catalog, deadline) => {
    visibleCatalog = catalog.map(({ name }) => name)
    const picked = await selector(message, catalog, deadline)
    validReply = picked !== undefined && !deadline.aborted
    return picked
  })
  const modelCalled = visibleCatalog.length > 0
  const selection = selectBrokerTools(groups, [], prompt, budgetBytes, () => 0, preferred)
  const finalSelected = [...selection.selected.values()].flatMap((set) => [...set])
  return {
    modelCalled,
    visibleCatalog,
    modelPicked: validReply ? [...(preferred ?? [])] : null,
    finalSelected,
    budgetBytes,
    usedBytes: selection.budget.bytes,
    overBudget: selection.budget.bytes > budgetBytes,
    invalidReply: modelCalled && !validReply,
    ...(modelCalled && !validReply && { failureKind: 'invalid_output' }),
  }
}

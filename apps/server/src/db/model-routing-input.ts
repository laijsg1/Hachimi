import type { DatabaseSync } from 'node:sqlite'
import type { SessionConfig } from '@hachimi/protocol'
import { readSessionConfig } from './workbench-state.ts'

export type RoutingInput = {
  routingMode: SessionConfig['routingMode']
  pinnedModel: string | null
  pinnedThoughtLevel: string | null
  preferredModel?: string | null
  preferredThoughtLevel?: string | null
  complexityScore?: number
}

export function freezeModelRouting(db: DatabaseSync): RoutingInput {
  const config = readSessionConfig(db)
  const pinned = config.routingMode === 'pinned'
  return {
    routingMode: config.routingMode, pinnedModel: pinned ? config.model ?? config.modelConfig?.currentValue ?? null : null,
    pinnedThoughtLevel: pinned ? config.thoughtLevel : null,
  }
}

export function modelRoutingInput(row: Record<string, unknown>): RoutingInput {
  const routingMode = row.routing_mode === 'pinned' ? 'pinned' : 'auto'
  const storedModel = typeof row.pinned_model === 'string' ? row.pinned_model : null
  const storedThought = typeof row.pinned_thought_level === 'string' ? row.pinned_thought_level : null
  return {
    routingMode,
    pinnedModel: routingMode === 'pinned' ? storedModel : null,
    pinnedThoughtLevel: routingMode === 'pinned' ? storedThought : null,
    ...(routingMode === 'auto' && (storedModel || storedThought) && {
      ...(storedModel && { preferredModel: storedModel }),
      preferredThoughtLevel: storedThought,
    }),
    complexityScore: typeof row.complexity_score === 'number' ? row.complexity_score : undefined,
  }
}

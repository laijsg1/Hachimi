import type { DatabaseSync } from 'node:sqlite'
import { taskBucketSchema } from '@hachimi/protocol'
import type { SessionConfig, TaskBucket } from '@hachimi/protocol'
import { readSessionConfig } from './workbench-state.ts'

export type RoutingInput = {
  routingMode: SessionConfig['routingMode']
  pinnedModel: string | null
  pinnedThoughtLevel: string | null
  taskBucket?: TaskBucket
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
  return {
    routingMode: row.routing_mode === 'pinned' ? 'pinned' : 'auto',
    pinnedModel: typeof row.pinned_model === 'string' ? row.pinned_model : null,
    pinnedThoughtLevel: typeof row.pinned_thought_level === 'string' ? row.pinned_thought_level : null,
    taskBucket: taskBucketSchema.safeParse(row.task_bucket).data,
    complexityScore: typeof row.complexity_score === 'number' ? row.complexity_score : undefined,
  }
}

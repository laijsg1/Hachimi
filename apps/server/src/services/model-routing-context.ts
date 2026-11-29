import type { TaskBucket } from '@hachimi/protocol'
import type { RoutingInput } from '../db/model-routing-input.ts'

export function modelRoutingContext(routing: RoutingInput, input: {
  instruction: string; multimodal: boolean; desktop: boolean; browserEnabled: boolean
}) {
  const { instruction: text, multimodal, desktop, browserEnabled } = input
  const trimmed = text.trim()
  const bytes = Buffer.byteLength(trimmed)
  const lineCount = trimmed ? trimmed.split(/\r?\n/u).length : 0
  const browser = desktop || browserEnabled
  const inferred: TaskBucket = multimodal ? 'multimodal_task' : browser ? 'browser_interact'
    : bytes >= 600 || lineCount >= 4 ? 'deep_synthesis' : 'quick_lookup'
  const features = 0.22 * Number(multimodal) + 0.22 * Number(browser)
    + Math.min(0.36, bytes / 1500) + Math.min(0.24, Math.max(0, lineCount - 1) * 0.06)
  return {
    taskBucket: routing.taskBucket ?? inferred,
    complexityScore: routing.complexityScore ?? Math.min(1, 0.08 + features),
    multimodal, desktop: browser,
  }
}

import type { TaskBucket } from '@hachimi/protocol'
import type { RoutingInput } from '../db/model-routing-input.ts'

const complexBuckets = new Set<TaskBucket>(['multimodal_task', 'web_research', 'deep_synthesis', 'code_verify'])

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
  const taskBucket = routing.taskBucket ?? inferred
  const features = 0.22 * Number(multimodal) + 0.22 * Number(browser)
    + Math.min(0.36, bytes / 1500) + Math.min(0.24, Math.max(0, lineCount - 1) * 0.06)
  const floor = complexBuckets.has(taskBucket) ? 0.72 : 0
  return {
    taskBucket,
    complexityScore: routing.complexityScore ?? Math.max(floor, Math.min(1, 0.08 + features)),
    multimodal, desktop: browser,
  }
}

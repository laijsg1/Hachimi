import { decodeSessionUpdate } from '@hachimi/server/evals'
import { usageFields } from '../../contracts/types.ts'
import type { Telemetry, Usage } from '../../contracts/types.ts'
import type { PromptObservation } from '@hachimi/server/evals'

function record(input: unknown): Readonly<Record<string, unknown>> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? Object.fromEntries(Object.entries(input)) : {}
}

export function numericUsage(input: unknown): Usage {
  const outer = record(input)
  const source = { ...outer, ...record(outer.usage) }
  return Object.fromEntries(usageFields.flatMap((key) => {
    const value = source[key]
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? [[key, value]] : []
  }))
}

export function inspectUsageNotification(wire: Readonly<Record<string, unknown>>) {
  const parsed = decodeSessionUpdate({ sessionId: 'fixture-session', update: wire })
  return { wire: numericUsage(wire), decoded: parsed?.type === 'usage_update' ? numericUsage(parsed.usage) : null }
}

export function telemetryRecorder() {
  const completed: Telemetry[] = []
  const active = new Map<string, { row: Telemetry; tools: Set<string> }>()
  function observe(channel: 'router' | 'worker', event: PromptObservation) {
    const key = event.invocationId ? channel + ':' + event.invocationId : channel
    if (event.kind === 'start') {
      active.set(key, { row: {
        mode: event.mode, sessionId: null, processGeneration: null, model: null, thoughtLevel: null, providerVersion: null,
        sessionSetupMs: null, promptMs: null, status: 'incomplete', frames: [], promptUsage: null, toolCalls: 0,
      }, tools: new Set() })
      return
    }
    const entry = active.get(key)
    if (!entry) return
    const { row, tools } = entry
    switch (event.kind) {
      case 'session':
        row.sessionId = event.sessionId
        row.processGeneration = event.processGeneration
        row.providerVersion = event.providerVersion ?? row.providerVersion
        break
      case 'negotiated':
        row.sessionId = event.sessionId
        row.processGeneration = event.processGeneration
        row.model = event.offer.model
        row.thoughtLevel = event.offer.thoughtLevel
        row.providerVersion = event.providerVersion ?? row.providerVersion
        row.sessionSetupMs = event.setupMs
        break
      case 'usage':
        row.frames.push({ wire: numericUsage(event.wire), decoded: event.decoded === null ? null : numericUsage(event.decoded) })
        break
      case 'tool': tools.add(event.id); break
      case 'prompt':
        row.promptUsage = event.usage === undefined || event.usage === null ? null : numericUsage(event.usage)
        row.promptMs = event.elapsedMs
        break
      case 'end':
        row.status = event.status
        row.toolCalls = tools.size
        completed.push(row)
        active.delete(key)
        break
    }
  }
  return { completed, observe }
}

export { attemptUsage, usageCoverage } from '../../core/usage.ts'

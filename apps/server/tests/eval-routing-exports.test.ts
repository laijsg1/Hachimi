import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { complexityTier, isFastModelFamily, isOrchestratorModel, isStrongModelFamily, resolveRoutingChannel } from '../src/eval-exports.ts'

test('exposes the routing complexity thresholds and existing model family predicates', () => {
  expect([0.34999, 0.35, 0.59999, 0.6].map(complexityTier)).toEqual(['low', 'medium', 'medium', 'high'])
  for (const family of ['NEON', 'carbon', 'Gemini-Pro']) expect(isStrongModelFamily(family)).toBe(true)
  for (const family of ['Hydrogen', 'FLASH', 'worker-lite']) expect(isFastModelFamily(family)).toBe(true)
  const prefix = randomUUID()
  const orchestrator = prefix + '-Neon-Orchestrator-Lite'
  expect(isOrchestratorModel(orchestrator)).toBe(true)
  expect(isStrongModelFamily(orchestrator)).toBe(false)
  expect(isFastModelFamily(orchestrator)).toBe(false)
  expect(isStrongModelFamily(prefix + '-profile')).toBe(false)
})

test('only selects the routing channel for no parent or a failed parent', () => {
  const channel = { infer: async () => 'synthetic classification' }
  const parent = randomUUID()
  expect(resolveRoutingChannel(null, undefined, channel)).toBe(channel)
  expect(resolveRoutingChannel(parent, 'failed', channel)).toBe(channel)
  expect(resolveRoutingChannel(parent, 'completed', channel)).toBeUndefined()
  expect(resolveRoutingChannel(parent, 'running', channel)).toBeUndefined()
  expect(resolveRoutingChannel(parent, undefined, channel)).toBeUndefined()
  expect(resolveRoutingChannel(null, undefined)).toBeUndefined()
})

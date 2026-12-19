import { describe, expect, test } from 'vitest'
import type { PromptObservation } from '@hachimi/server/product-harness'
import { analyzeRouterCacheRebuilds } from '../src/adapters/hachimi/product-chat-dream-runner.ts'

type Obs = { source: 'router' | 'worker'; event: PromptObservation }

describe('analyzeRouterCacheRebuilds', () => {
  test('ignores pre-prompt same-invocation negotiation retries before session establishment', () => {
    const obs: Obs[] = [
      { source: 'router', event: { kind: 'start', invocationId: 'inv-1', mode: 'coord' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-1', mode: 'coord', sessionId: 's1', processGeneration: 1, providerVersion: '1', path: 'new' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-1', mode: 'coord', sessionId: 's2', processGeneration: 2, providerVersion: '1', path: 'new' } },
      { source: 'router', event: { kind: 'prompt', invocationId: 'inv-1', usage: null, elapsedMs: 120 } },
      { source: 'router', event: { kind: 'end', invocationId: 'inv-1', status: 'completed' } },
    ]
    expect(analyzeRouterCacheRebuilds(obs, [])).toEqual({ unjustified: 0, allowedPrivacy: 0 })
  })

  test('counts rebuild when an established session is replaced within the same invocation or across distinct invocations', () => {
    const afterPromptSameInv: Obs[] = [
      { source: 'router', event: { kind: 'start', invocationId: 'inv-1', mode: 'coord' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-1', mode: 'coord', sessionId: 's1', processGeneration: 1, providerVersion: '1', path: 'new' } },
      { source: 'router', event: { kind: 'prompt', invocationId: 'inv-1', usage: null, elapsedMs: 50 } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-1', mode: 'coord', sessionId: 's2', processGeneration: 2, providerVersion: '1', path: 'new' } },
    ]
    expect(analyzeRouterCacheRebuilds(afterPromptSameInv, [])).toEqual({ unjustified: 1, allowedPrivacy: 0 })

    const afterHotSameInv: Obs[] = [
      { source: 'router', event: { kind: 'start', invocationId: 'inv-1', mode: 'coord' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-1', mode: 'coord', sessionId: 's1', processGeneration: 1, providerVersion: '1', path: 'hot' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-1', mode: 'coord', sessionId: 's2', processGeneration: 2, providerVersion: '1', path: 'new' } },
    ]
    expect(analyzeRouterCacheRebuilds(afterHotSameInv, [])).toEqual({ unjustified: 1, allowedPrivacy: 0 })

    const acrossDistinctInvocations: Obs[] = [
      { source: 'router', event: { kind: 'start', invocationId: 'inv-1', mode: 'coord' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-1', mode: 'coord', sessionId: 's1', processGeneration: 1, providerVersion: '1', path: 'new' } },
      { source: 'router', event: { kind: 'start', invocationId: 'inv-2', mode: 'coord' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-2', mode: 'coord', sessionId: 's2', processGeneration: 2, providerVersion: '1', path: 'new' } },
    ]
    expect(analyzeRouterCacheRebuilds(acrossDistinctInvocations, [])).toEqual({ unjustified: 1, allowedPrivacy: 0 })
  })

  test('excuses rebuild after a privacy event and ignores zero_tool / worker invocations', () => {
    const obs: Obs[] = [
      { source: 'router', event: { kind: 'start', invocationId: 'zt-1', mode: 'zero_tool' } },
      { source: 'router', event: { kind: 'session', invocationId: 'zt-1', mode: 'zero_tool', sessionId: 'sz1', processGeneration: 1, providerVersion: '1', path: 'new' } },
      { source: 'worker', event: { kind: 'start', invocationId: 'w-1', mode: 'worker' } },
      { source: 'worker', event: { kind: 'session', invocationId: 'w-1', mode: 'worker', sessionId: 'sw1', processGeneration: 1, providerVersion: '1', path: 'new' } },
      { source: 'router', event: { kind: 'start', invocationId: 'inv-1', mode: 'coord' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-1', mode: 'coord', sessionId: 's1', processGeneration: 1, providerVersion: '1', path: 'new' } },
      { source: 'router', event: { kind: 'prompt', invocationId: 'inv-1', usage: null, elapsedMs: 50 } },
      { source: 'router', event: { kind: 'end', invocationId: 'inv-1', status: 'completed' } },
      // index 8: privacy event occurred right before index 8
      { source: 'router', event: { kind: 'start', invocationId: 'inv-2', mode: 'coord' } },
      { source: 'router', event: { kind: 'session', invocationId: 'inv-2', mode: 'coord', sessionId: 's2', processGeneration: 2, providerVersion: '1', path: 'new' } },
    ]
    expect(analyzeRouterCacheRebuilds(obs, [8])).toEqual({ unjustified: 0, allowedPrivacy: 1 })
  })
})

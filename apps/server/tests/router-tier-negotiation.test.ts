import { expect, it, vi } from 'vitest'
import { parseModelJson } from '../src/acp/model-json.ts'
import { negotiateRouterModel, routerTierPreferences } from '../src/acp/router-tier-negotiation.ts'
import type { RouterFallback } from '../src/acp/router-tier-negotiation.ts'
import { sessionOffer } from '../src/acp/session-config.ts'

function offer(model: string, models: string[] = []) {
  return sessionOffer([
    { id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: model, options: models.map((value) => ({ value, name: value })) },
    { id: 'effort', category: 'thought_level', type: 'select', name: 'Effort', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
  ])
}

it.each([
  ['neon', 'neon-2026-11'], ['neon', 'gemini-5-pro-002'], ['neon', 'gemini-4-carbon-latest'],
  ['hydrogen', 'hydrogen-2026-11'], ['hydrogen', 'gemini-5-flash-002'], ['hydrogen', 'gemini-5-lite-preview'],
] as const)('prefers the %s family variant %s over the currently selected model', async (tier, next) => {
  const fallback: RouterFallback[] = []
  const selectModel = vi.fn(async (model: string) => offer(model))
  const confirmArm = vi.fn(async () => true)
  await negotiateRouterModel(routerTierPreferences(tier), fallback)({
    providerVersion: null, initial: offer('unrelated-model', ['unrelated-model', next]), selectModel, confirmArm,
  })
  expect(selectModel).toHaveBeenCalledExactlyOnceWith(next)
  expect(confirmArm).toHaveBeenCalledExactlyOnceWith({ modelId: next, thoughtLevel: 'low' })
  expect(fallback).toContain('model_not_offered')
})

it('tries another matching model when the preferred arm cannot be confirmed', async () => {
  const fallback: RouterFallback[] = []
  const selectModel = vi.fn(async (model: string) => offer(model))
  const confirmArm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  await negotiateRouterModel(routerTierPreferences('neon'), fallback)({
    providerVersion: null, initial: offer('gemini-4-hydrogen', ['gemini-4-neon', 'gemini-5-pro-002']), selectModel, confirmArm,
  })
  expect(selectModel.mock.calls).toEqual([['gemini-4-neon'], ['gemini-5-pro-002']])
  expect(confirmArm).toHaveBeenCalledTimes(2)
})

it('parses bare or fenced JSON and rejects surrounding prose', () => {
  for (const reply of ['{"title":"测试"}', ' ```json\n{"title":"测试"}\n``` ', '```\r\n{"title":"测试"}\r\n```']) {
    expect(parseModelJson(reply)).toEqual({ title: '测试' })
  }
  expect(() => parseModelJson('Result\n```json\n{}\n```')).toThrow(SyntaxError)
})

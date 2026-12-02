import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { PromptObservation } from '../src/acp/prompt-observer.ts'
import type { RouterContinuation, RouterSetup } from '../src/acp/router-acp-executor.ts'
import { residentFixture } from './support/resident-fixture.ts'

it.each([true, false])('opens cold sessions until the model is reported and sends only confirmed prompts (recovers=%s)', async (recovers) => {
  const observations: PromptObservation[] = []
  const negotiated: (string | null)[] = []
  const reply = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } } }
  let fixtureDir = ''
  const f = await residentFixture({ routerHideConfig: true, usage: true, steps: [reply] }, {
    model: 'gemini-4-neon',
    thought: 'medium',
    modelRetryDelaysMs: [1, 2, 4],
    observePrompt(event) {
      observations.push(event)
      if (recovers && event.kind === 'session' && event.processGeneration === 1) {
        writeFileSync(join(fixtureDir, 'fixture.json'), JSON.stringify({ routerHideConfig: false, usage: true, steps: [reply] }))
      }
    },
    onNegotiated: (offer) => negotiated.push(offer.model),
  })
  fixtureDir = f.dir
  try {
    const homeScope = randomUUID()
    const routerId = randomUUID()
    const account = randomUUID()
    const epoch = randomUUID()
    const setups: RouterSetup[] = []
    let fence = 0
    const makeCont = (): RouterContinuation => {
      const prev = setups.at(-1)
      return {
        scope: { format: 1, role: 'router', mode: 'coord', homeScope, routerId, account, epoch, fence: ++fence,
          credential: 'anonymous', cwd: f.cwd, sessionId: prev?.sessionId },
        expected: prev, verifyIdentity: () => Promise.resolve(true),
        beforePrompt: (s) => setups.push(s), observeContext() {}, captured() {}, settled() {},
      }
    }

    const first = await f.runTurn('cold turn', makeCont())
    if (!recovers) {
      expect(first).toEqual({ status: 'failed', seen: [] })
      expect(setups).toEqual([])
      const inbound = (await f.wireFrames()).filter((e) => e.direction === 'in')
      expect(inbound.filter((e) => e.frame.method === 'session/new')).toHaveLength(4)
      expect(inbound.some((e) => e.frame.method === 'session/prompt')).toBe(false)
      return
    }
    expect(first).toEqual({ status: 'completed', seen: ['recovered'] })
    expect(f.coordLaunches).toBe(2)
    expect(negotiated).toEqual(['gemini-4-neon'])
    expect(f.budget.routerResidentBytes).toBe(20)
    expect(setups).toHaveLength(1)
    expect(observations.filter((e) => e.kind === 'session')).toMatchObject([
      { kind: 'session', mode: 'coord', processGeneration: 1, path: 'new' },
      { kind: 'session', mode: 'coord', processGeneration: 2, path: 'new' },
    ])
    expect(observations.filter((e) => e.kind === 'negotiated')).toMatchObject([
      { kind: 'negotiated', mode: 'coord', processGeneration: 2, offer: { model: 'gemini-4-neon' } },
    ])

    const frames = await f.wireFrames()
    const inFrames = frames.filter((e) => e.direction === 'in')
    expect(inFrames.filter((e) => e.frame.method === 'session/new')).toHaveLength(2)
    const prompts = inFrames.filter((e) => e.frame.method === 'session/prompt')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.frame.params).toMatchObject({ sessionId: setups[0]?.sessionId })

    const second = await f.runTurn('warm turn', makeCont())
    expect(second).toEqual({ status: 'completed', seen: ['recovered'] })
    expect(f.coordLaunches).toBe(2)
    expect(setups[1]?.processId).toBe(setups[0]?.processId)
    expect(observations.filter((e) => e.kind === 'session').at(-1)).toMatchObject({
      kind: 'session', mode: 'coord', processGeneration: 2, path: 'hot',
    })
  } finally { await f.close() }
})

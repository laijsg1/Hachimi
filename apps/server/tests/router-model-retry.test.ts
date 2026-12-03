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

it.each([true, false])('retries an unreported model on the sealed session across fresh processes (recovers=%s)', async (recovers) => {
  const spec = { usage: true, steps: [] }
  let scenarioPath = ''
  const f = await residentFixture(spec, {
    model: 'gemini-4-neon', thought: 'medium', modelRetryDelaysMs: [1, 2, 4],
    observePrompt(event) {
      if (recovers && event.kind === 'session' && event.path === 'resume' && event.processGeneration === 2) {
        writeFileSync(scenarioPath, JSON.stringify(spec))
      }
    },
  })
  try {
    scenarioPath = join(f.dir, 'fixture.json')
    const setups: RouterSetup[] = []
    let generation = 0
    const receipts: [number, boolean][] = []
    const invalidations: string[] = []
    let exhausted = 0
    const seed: RouterContinuation = {
      scope: { format: 1, role: 'router', mode: 'coord', homeScope: randomUUID(), routerId: randomUUID(),
        account: randomUUID(), epoch: randomUUID(), fence: 1, credential: 'anonymous', cwd: f.cwd },
      verifyIdentity: () => Promise.resolve(true), beforePrompt: s => setups.push(s),
      observeContext() {}, captured() {}, settled() {},
      activated: (_id, value) => { generation = value },
      storageResult: stored => receipts.push([generation, stored]), invalidateBinding: reason => invalidations.push(reason),
      onResumeModelUnreported: () => { exhausted++ },
    }
    expect((await f.runTurn('seed', seed)).status).toBe('completed')
    await f.router.retire()
    expect(receipts).toEqual([[1, true]])
    const original = setups[0]!
    const offset = (await f.wireFrames()).length
    writeFileSync(scenarioPath, JSON.stringify({ ...spec, routerHideConfig: true }))
    const result = await f.runTurn('resume', { ...seed, expected: original, storageConfirmed: true,
      scope: { ...seed.scope, fence: 2, sessionId: original.sessionId } })
    expect(result.status).toBe(recovers ? 'completed' : 'failed')
    const frames = (await f.wireFrames()).slice(offset).filter(e => e.direction === 'in')
    const resumes = frames.filter(e => e.frame.method === 'session/resume')
    expect(resumes).toHaveLength(recovers ? 2 : 4)
    expect(new Set(resumes.map(e => e.pid)).size).toBe(resumes.length)
    for (const e of resumes) expect(e.frame.params).toMatchObject({ sessionId: original.sessionId })
    expect(frames.filter(e => e.frame.method === 'session/new')).toHaveLength(0)
    const prompts = frames.filter(e => e.frame.method === 'session/prompt')
    expect(prompts.map(e => e.pid)).toEqual(recovers ? [resumes.at(-1)!.pid] : [])
    expect(setups.map(s => s.sessionId)).toEqual(recovers ? [original.sessionId, original.sessionId] : [original.sessionId])
    expect(receipts).toEqual(recovers ? [[1, true]] : [[1, true], [5, false]])
    expect(invalidations).toEqual([])
    expect(exhausted).toBe(recovers ? 0 : 1)
  } finally { await f.close() }
})

it.each([true, false])('retries an unreported model on zero_tool cold sessions (recovers=%s)', async (recovers) => {
  const reply = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"ok":true}' } } }
  let fixtureDir = ''
  const f = await residentFixture({ routerHideConfig: true, usage: true, steps: [reply] }, {
    modelRetryDelaysMs: [1, 2, 4],
    observePrompt(event) {
      if (recovers && event.kind === 'session' && event.mode === 'zero_tool' && event.processGeneration === 1) {
        writeFileSync(join(fixtureDir, 'fixture.json'), JSON.stringify({ routerHideConfig: false, usage: true, steps: [reply] }))
      }
    },
  })
  fixtureDir = f.dir
  try {
    let seen = ''
    const status = await f.router.execute({
      mode: 'zero_tool',
      tier: 'hydrogen',
      usage: { role: 'micro', origin: 'router_intent' },
      blocks: [{ type: 'text', text: 'ping' }],
      signal: new AbortController().signal,
      text: (delta) => { seen += delta },
    })
    expect(status).toBe(recovers ? 'completed' : 'failed')
    expect(seen).toBe(recovers ? '{"ok":true}' : '')
    expect(f.microLaunches).toBe(recovers ? 2 : 4)
  } finally { await f.close() }
})

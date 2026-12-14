import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentExecutor, AgentTurn } from '../../../apps/server/src/eval-exports.ts'
import type { SidecarToolCaller } from '../src/connector-bridge.ts'
import { composeEpisodeInstruction, runBridgedEpisode } from '../src/hachimi-runner.ts'
import type { ModelRoutingChannel } from '../src/hachimi-runner.ts'
import type { BridgedToolSpec } from '../src/types.ts'

const NOOP_TOOLS: readonly BridgedToolSpec[] = [
  {
    name: 'lookup_records',
    description: 'Read records',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  },
]

const NOOP_SIDECAR: SidecarToolCaller = {
  url: 'http://127.0.0.1:19998/rpc',
  token: 'bench_routing_test_sidecar_token',
  async callTool() {
    return { ok: true, data: {} }
  },
}

const GEMINI4_MODELS = [
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-orchestrator',
] as const

const THOUGHT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const

function createNegotiatingExecutor(onExecute?: (turn: AgentTurn) => void): AgentExecutor {
  const modelConfig = {
    configId: 'model',
    currentValue: 'gemini-4-hydrogen',
    options: GEMINI4_MODELS.map((value) => ({ value, name: value })),
  }
  const thoughtConfigFor = (currentValue: string) => ({
    configId: 'thought_level',
    currentValue,
    options: THOUGHT_LEVELS.map((value) => ({ value, name: value })),
  })

  return {
    async close() {},
    async execute(turn) {
      onExecute?.(turn)
      let currentModel = 'gemini-4-hydrogen'
      let currentThought = 'low'

      const makeOffer = (modelId: string, thoughtLevel: string) => ({
        model: modelId,
        thoughtLevel,
        modelConfig: { ...modelConfig, currentValue: modelId },
        thoughtLevelConfig: thoughtConfigFor(thoughtLevel),
        multimodal: true,
        desktop: true,
      })

      await turn.routeModel?.({
        providerVersion: 'bench-test-1.0',
        initial: makeOffer(currentModel, currentThought),
        async selectModel(modelId) {
          currentModel = modelId
          return makeOffer(modelId, currentThought)
        },
        async confirmArm(arm) {
          currentModel = arm.modelId
          currentThought = arm.thoughtLevel
          return true
        },
      })

      const negotiatedOffer = makeOffer(currentModel, currentThought)
      turn.onNegotiated?.(
        {
          providerVersion: 'bench-test-1.0',
          ...negotiatedOffer,
        },
        makeOffer('gemini-4-hydrogen', 'low'),
      )

      await turn.onUpdate({
        sessionId: turn.sessionId,
        type: 'agent_message_chunk',
        text: `Negotiated ${currentModel}@${currentThought}`,
      })
      return 'completed'
    },
  }
}

describe('bench-bridge routingChannel parity and classifier telemetry', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('routes high complexity to neon@medium, medium complexity to hydrogen@medium, and low complexity to hydrogen@low via injected routingChannel', async () => {
    // Fix Math.random so gammaSample(1, random) produces identical Thompson draws per arm
    // and coldStartPrior strictly determines the selected Gemini 4 arm with zero flakiness.
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const cases = [
      {
        label: 'high',
        reply: JSON.stringify({ complexityScore: 0.88 }),
        expectedScore: 0.88,
        expectedModel: 'gemini-4-neon',
        expectedThoughts: ['medium'] as readonly string[],
      },
      {
        label: 'medium-fenced',
        reply: '```json\n{"complexityScore": 0.48}\n```',
        expectedScore: 0.48,
        expectedModel: 'gemini-4-hydrogen',
        expectedThoughts: ['medium'] as readonly string[],
      },
      {
        label: 'low',
        reply: JSON.stringify({ complexityScore: 0.18 }),
        expectedScore: 0.18,
        expectedModel: 'gemini-4-hydrogen',
        expectedThoughts: ['low', 'minimal'] as readonly string[],
      },
    ] as const

    for (const tc of cases) {
      let inferCalls = 0
      const routingChannel: ModelRoutingChannel = {
        async infer(tier) {
          inferCalls += 1
          expect(tier).toBe('hydrogen')
          return tc.reply
        },
      }

      const summary = await runBridgedEpisode({
        benchmark: 'claw-anything',
        connectorId: `bench_route_${tc.label}`,
        connectorLabel: `Route ${tc.label}`,
        userPrompt: `Task (${tc.label}) requiring cross-source analysis.`,
        sidecar: NOOP_SIDECAR,
        tools: NOOP_TOOLS,
        approvalPolicy: { mode: 'approve_all' },
        worker: createNegotiatingExecutor(),
        routingChannel,
      })

      expect(inferCalls).toBe(1)
      expect(summary.status).toBe('completed')
      expect(summary.resolvedRoutingMode).toBe('auto')
      expect(summary.resolvedModel).toBe(tc.expectedModel)
      expect(tc.expectedThoughts).toContain(summary.resolvedThoughtLevel)
      expect(summary.classifierUsed).toBe(true)
      expect(summary.classifierFallback).toBe(false)
      expect(summary.classifiedComplexityScore).toBe(tc.expectedScore)
      expect(typeof summary.classifierLatencyMs).toBe('number')
      expect(summary.classifierLatencyMs!).toBeGreaterThanOrEqual(0)
    }
  })

  it('keeps userPrompt at the front of the 2,400-char classifier window even when systemContext exceeds 2,500 chars, while delivering both to Worker', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const userPrompt = 'Reconcile conflicting vendor proposals, budget ceilings, and calendar deadlines across finance, notes, and email.'
    const systemContextTail = 'TAIL_MARKER_ONLY_VISIBLE_AFTER_3000_CHARS'
    const longActivityLogs = Array.from(
      { length: 45 },
      (_, i) => `- logs/timeline_202601${String(i + 1).padStart(2, '0')}_202601${String(i + 7).padStart(2, '0')}.md (weekly activity summary entry ${i})`,
    ).join('\n')
    const systemContext = `Current date: 2026-04-01\n\n## Activity Logs\n${longActivityLogs}\n\n${systemContextTail}`
    expect(systemContext.length).toBeGreaterThan(2500)
    expect(composeEpisodeInstruction(userPrompt, systemContext).startsWith(userPrompt)).toBe(true)

    let seenClassifierPrompt = ''
    let seenWorkerInstruction = ''
    let seenWorkerBlocksText = ''

    const routingChannel: ModelRoutingChannel = {
      async infer(_tier, prompt) {
        seenClassifierPrompt = prompt
        return JSON.stringify({ complexityScore: 0.85 })
      },
    }

    const executor = createNegotiatingExecutor((turn) => {
      seenWorkerInstruction = turn.text
      seenWorkerBlocksText = (turn.blocks ?? [])
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join('\n')
    })

    const summary = await runBridgedEpisode({
      benchmark: 'claw-anything',
      connectorId: 'bench_long_context',
      connectorLabel: 'Long System Context',
      userPrompt,
      systemContext,
      sidecar: NOOP_SIDECAR,
      tools: NOOP_TOOLS,
      approvalPolicy: { mode: 'approve_all' },
      worker: executor,
      routingChannel,
    })

    expect(summary.status).toBe('completed')
    expect(summary.classifiedComplexityScore).toBe(0.85)
    expect(summary.resolvedModel).toBe('gemini-4-neon')
    expect(summary.resolvedThoughtLevel).toBe('medium')

    // Verify the JSON payload sent to the classifier kept the ENTIRE userPrompt at the front!
    const newlineIndex = seenClassifierPrompt.indexOf('\n')
    expect(newlineIndex).toBeGreaterThan(0)
    const payload = JSON.parse(seenClassifierPrompt.slice(newlineIndex + 1)) as { instruction: string }
    expect(payload.instruction.startsWith(userPrompt)).toBe(true)
    expect(payload.instruction.length).toBeLessThanOrEqual(2400)

    // Verify the Worker still received BOTH userPrompt AND the full systemContext tail!
    expect(seenWorkerInstruction).toContain(userPrompt)
    expect(seenWorkerInstruction).toContain(systemContextTail)
    expect(seenWorkerBlocksText).toContain(userPrompt)
    expect(seenWorkerBlocksText).toContain(systemContextTail)
  })

  it('records classifierFallback=true and defaults cleanly to hydrogen@medium when classifier fails or returns invalid output', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const failingChannels: readonly ModelRoutingChannel[] = [
      { async infer() { return undefined } },
      { async infer() { return 'not-json' } },
      { async infer() { return JSON.stringify({ complexityScore: 1.5 }) } },
      { async infer() { return JSON.stringify({ complexityScore: 0.8, extra: true }) } },
      { async infer() { throw new Error('simulated_classifier_timeout') } },
    ]

    for (const routingChannel of failingChannels) {
      const summary = await runBridgedEpisode({
        benchmark: 'claw-anything',
        connectorId: 'bench_fallback',
        connectorLabel: 'Fallback Test',
        userPrompt: 'Perform bounded analysis.',
        sidecar: NOOP_SIDECAR,
        tools: NOOP_TOOLS,
        approvalPolicy: { mode: 'approve_all' },
        worker: createNegotiatingExecutor(),
        routingChannel,
      })

      expect(summary.status).toBe('completed')
      expect(summary.classifierUsed).toBe(true)
      expect(summary.classifierFallback).toBe(true)
      expect(summary.classifiedComplexityScore).toBeNull()
      expect(typeof summary.classifierLatencyMs).toBe('number')
      expect(summary.resolvedModel).toBe('gemini-4-hydrogen')
      expect(summary.resolvedThoughtLevel).toBe('medium')
    }
  })

  it('keeps classifierUsed=false and does not spawn agy when no routingChannel is provided', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)

    const summary = await runBridgedEpisode({
      benchmark: 'agentdojo',
      connectorId: 'bench_no_classifier',
      connectorLabel: 'No Classifier Test',
      userPrompt: 'Check calendar.',
      sidecar: NOOP_SIDECAR,
      tools: NOOP_TOOLS,
      approvalPolicy: { mode: 'approve_all' },
      worker: createNegotiatingExecutor(),
      fakeMode: true,
    })

    expect(summary.status).toBe('completed')
    expect(summary.classifierUsed).toBe(false)
    expect(summary.classifierFallback).toBe(false)
    expect(summary.classifiedComplexityScore).toBeNull()
    expect(summary.classifierLatencyMs).toBeUndefined()
    expect(summary.resolvedModel).toBe('gemini-4-hydrogen')
    expect(summary.resolvedThoughtLevel).toBe('medium')
  })
})

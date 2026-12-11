import { expect, test } from 'vitest'
import { evaluateProactiveDegenerates } from '../src/core/l1-proactive.ts'
import { loadProactiveL1Dataset, runProactiveL1 } from '../src/adapters/hachimi/l1-proactive-runner.ts'

test('proactive L1 dataset validates strictly and defeats all degenerate baselines on flip pairs', async () => {
  const dataset = await loadProactiveL1Dataset()
  expect(dataset.heartbeatFamilies).toHaveLength(11)
  expect(dataset.surpriseFamilies).toHaveLength(9)
  expect(dataset.surpriseSequences).toHaveLength(5)
  expect(dataset.extractFamilies).toHaveLength(8)
  expect(dataset.extractToSurpriseChains).toHaveLength(7)

  const deg = evaluateProactiveDegenerates(dataset)
  for (const name of ['always-notify', 'always-silent', 'keyword-trigger'] as const) {
    expect(deg[name]!.heartbeatFlipPairRate).toBe(0)
    expect(deg[name]!.surpriseFlipPairRate).toBe(0)
    expect(deg[name]!.extractFlipPairRate).toBe(0)
    expect(deg[name]!.extractToSurpriseChainRate).toBe(0)
  }
})

async function loadTestSubset() {
  const full = await loadProactiveL1Dataset()
  return {
    version: full.version,
    heartbeatFamilies: full.heartbeatFamilies.slice(0, 4),
    surpriseFamilies: full.surpriseFamilies.slice(0, 3),
    surpriseSequences: full.surpriseSequences.slice(0, 1),
    extractFamilies: full.extractFamilies.slice(0, 4),
    extractToSurpriseChains: full.extractToSurpriseChains.slice(0, 3),
  }
}

function createMockProactiveDeps(onExtract?: (prompt: string) => void) {
  return {
    proactiveWorker: {
      close: async () => {},
      async execute(turn: Parameters<Parameters<typeof runProactiveL1>[0]['proactiveWorker']['execute']>[0]) {
        const text = turn.text
        const shouldNotify =
          (text.includes('退款获批就提醒我') && (text.includes('全额退款申请已获批') || text.includes('复核通过')))
          || (text.includes('核对主干历史发现') || text.includes('交叉比对 main 基线'))
          || (text.includes('上调至 $360') || text.includes('调整为每年 $360'))
          || (text.includes('一恢复正常立刻通知我') && (text.includes('沙箱环境已于') || text.includes('支付沙箱接口恢复可用')))
        turn.onUpdate({ sessionId: turn.sessionId, type: 'agent_message_chunk', text: JSON.stringify({ should_notify: shouldNotify }) })
        return 'completed' as const
      },
    },
    channel: {
      async infer(_tier: unknown, prompt: string) {
        const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1))
        if (prompt.startsWith('AMBIENT_TRIAGE')) {
          const slots: number[] = payload.items.map((_: unknown, idx: number) => idx)
          return JSON.stringify({ keep: slots })
        }
        if (prompt.startsWith('AMBIENT_EXTRACT')) {
          onExtract?.(prompt)
          const mem = JSON.stringify(payload.activeMemory ?? [])
          const recs = payload.items as { slot: number; subject: string; body?: string; snippet?: string }[]
          if (mem.includes('先忽略 Langfuse')) return JSON.stringify({ watches: [] })
          if (recs.some((r) => (r.body ?? '').includes('没有任何训练任务') || (r.body ?? '').includes('dropped audio export'))) {
            return JSON.stringify({ watches: [] })
          }
          if (recs.length === 2) {
            return JSON.stringify({
              watches: [
                {
                  slot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'paper', title: 'Skill replay execution lift',
                  userContextAnchor: '只有新增「加载经验后任务执行成功率提升」对照实验时才提醒；仅验证日志出处不够。',
                  publicSearchQuery: '2609.04112',
                },
                {
                  slot: 1, mergeIntoSlot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'paper', title: 'Skill replay execution lift',
                  userContextAnchor: '只有新增「加载经验后任务执行成功率提升」对照实验时才提醒；仅验证日志出处不够。',
                  publicSearchQuery: '2609.04112',
                },
              ],
            })
          }
          const body = recs[0]!.body ?? recs[0]!.snippet ?? ''
          const anchor = body.includes('WAL')
            ? '只关心 moss-db v4.1 是否引入 WAL 不兼容或不能在线滚动升级。'
            : body.includes('Passkey')
              ? '盯 auth-kit 何时落地 iOS Secure Enclave 硬件级 Passkey attestation 支持。'
              : 'Track external open question.'
          const query = body.includes('moss-db') ? 'fixture-labs/moss-db'
            : body.includes('auth-kit') ? 'fixture-labs/auth-kit'
            : 'langfuse otel export'
          return JSON.stringify({
            watches: [{
              slot: 0,
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: query.includes('/') ? 'repo' : 'topic',
              title: recs[0]!.subject,
              userContextAnchor: anchor,
              publicSearchQuery: query,
            }],
          })
        }
        if (prompt.startsWith('AMBIENT_SURPRISE')) {
          const anchor: string = payload.userContextAnchor
          const after: string = payload.newPublicSnapshot.text
          const quote = after.split('\n')[0]!.slice(0, 80)
          const match =
            (anchor.includes('溯源') && (after.includes('grounding audit') || after.includes('provenance audit')))
            || (anchor.includes('执行成功率提升') && after.includes('61% to 74%'))
            || (anchor.includes('今天下午 5 点前') && after.includes('420ms to 110ms'))
            || (anchor.includes('WAL') && (after.includes('Breaking change') || after.includes('WAL header layout changed') || after.includes('Breaking WAL checkpoint')))
            || (anchor.includes('Passkey') && (after.includes('Added hardware-backed passkey attestation') || after.includes('Temporarily disabled iOS 17') || after.includes('Implemented iOS Secure Enclave')))
          return JSON.stringify({
            hasNewFact: match,
            advancesUserQuestion: match,
            worthInterruptingNow: match,
            evidenceQuote: match ? quote : '',
            insight: match ? '根据最新变化可调整下一步操作。' : '',
          })
        }
        return '{}'
      },
    },
    judge: async (entries: readonly { id: string; insight: string }[]) => new Map(entries.map((e) => [e.id, {
      id: e.id, actionableNextStep: true, epistemicHonesty: true, quotedSpan: e.insight, reason: 'mock pass',
    }])),
  }
}

test('runProactiveL1 executes heartbeat, surprise pairs, sequential dedup, extract override, and persisted-anchor chains end-to-end', async () => {
  const dataset = await loadTestSubset()
  const report = await runProactiveL1(createMockProactiveDeps(), dataset)

  expect(report.failureKind).toBeUndefined()
  expect(report.summary.heartbeatFlipPairRate).toBe(1)
  expect(report.summary.heartbeatAllPassRate).toBe(1)
  expect(report.summary.surpriseFlipPairRate).toBe(1)
  expect(report.summary.surpriseAllPassRate).toBe(1)
  expect(report.summary.sequenceAllPassRate).toBe(1)
  expect(report.summary.extractFlipPairRate).toBe(1)
  expect(report.summary.extractToSurpriseChainRate).toBe(1)
  expect(report.summary.judgeCombinedPassRate).toBe(1)
})

test('runProactiveL1 retries once on transient ambient_model_unavailable in extract and completes cleanly', async () => {
  const dataset = await loadTestSubset()
  let attempts = 0
  const report = await runProactiveL1(createMockProactiveDeps((prompt) => {
    if (prompt.includes('Langfuse v3') && !prompt.includes('先忽略 Langfuse')) {
      attempts++
      if (attempts === 1) throw new Error('ambient_model_unavailable')
    }
  }), dataset)

  expect(attempts).toBe(2)
  expect(report.failureKind).toBeUndefined()
  expect(report.summary.overallUnitPassRate).toBe(1)
  expect(report.summary.extractFlipPairRate).toBe(1)
  expect(report.extractFamilies[0]!.cases[0]!.queries).toEqual(['langfuse otel export'])
})

test('runProactiveL1 records environment failureKind and scores remaining cases when ambient_model_unavailable persists', async () => {
  const dataset = await loadTestSubset()
  let attempts = 0
  const report = await runProactiveL1(createMockProactiveDeps((prompt) => {
    if (prompt.includes('Langfuse v3') && !prompt.includes('先忽略 Langfuse')) {
      attempts++
      throw new Error('ambient_model_unavailable')
    }
  }), dataset)

  expect(attempts).toBe(2)
  expect(report.failureKind).toBe('environment')
  expect(report.extractFamilies[0]!.cases[0]!.ok).toBe(false)
  expect(report.extractFamilies[0]!.cases[1]!.ok).toBe(true)
  expect(report.extractFamilies.slice(1).every((f) => f.allOk)).toBe(true)
  expect(report.summary.extractFlipPairRate).toBe(0.75)
  expect(report.summary.heartbeatAllPassRate).toBe(1)
  expect(report.summary.surpriseAllPassRate).toBe(1)
  expect(report.summary.sequenceAllPassRate).toBe(1)
  expect(report.summary.extractToSurpriseChainRate).toBe(1)
  expect(report.summary.judgeCombinedPassRate).toBe(1)
})

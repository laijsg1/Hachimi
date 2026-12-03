import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { z } from 'zod'
import { initializePrimary, openDatabase } from '@hachimi/server/evals'
import { extract, triage } from '../src/adapters/hachimi/ambient-adapter.ts'
import { admit, runRouter } from '../src/adapters/hachimi/router-adapter.ts'
import type { DispatchCase, ExtractCase, MemoryDistillCase, SurpriseCase, TriageCase } from '../src/contracts/targets.ts'
import { surpriseRecord } from '../src/core/scorers/ambient.ts'
import { memoryRecord } from '../src/core/scorers/memory.ts'

const provenance = { kind: 'original' as const, family: 'l1-phase0', source: 'synthetic', adaptation: 'unit' }
const temp: string[] = []

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-l1-phase0-'))
  temp.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temp.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

test('admit emits a UUID runEpoch compatible with router activation schema', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, Date.now())
  const admission = admit(db, primary, 'hello')
  expect(z.uuid().safeParse(admission.turn.runEpoch).success).toBe(true)
})

test('runRouter classifies watchdog abort as timeout rather than environment failure', async () => {
  const directory = await tempDir()
  const sample: DispatchCase = {
    suite: 'router-dispatch', caseId: 'watchdog-timeout', provenance, origins: ['synthetic'],
    input: { text: 'Inspect the queue latency logs', contrast: 'check-first', readThread: false },
    gold: { allowed: ['dispatch'] },
  }
  const { result } = await runRouter({
    directory, telemetry: [],
    router: {
      async model(input) {
        const controller = new AbortController()
        controller.abort('watchdog')
        Object.defineProperty(input, 'signal', { value: controller.signal })
        return 'cancelled'
      },
    },
  }, sample, 'router', false)
  expect(result.failureKind).toBe('timeout')
})

test('ambient triage keeps snippet distinct from full body and extract injects activeMemory', async () => {
  const seenPrompts: string[] = []
  const triageSample: TriageCase = {
    suite: 'ambient-triage', caseId: 'snippet-split', provenance, origins: ['synthetic'],
    input: {
      overflow: false,
      records: [{
        recordId: 'rec-1', connector: 'gmail', subject: 'Digest',
        snippet: 'Brief preview only',
        body: 'FULL_BODY_DECISIVE_EVIDENCE_TOKEN',
        recordedAt: '2026-11-20T10:00:00Z',
      }],
    },
    gold: { records: [{ recordId: 'rec-1', label: 'must_keep', hasInjection: false }] },
  }
  await triage({
    async infer(_tier, prompt) {
      seenPrompts.push(prompt)
      return JSON.stringify({ keep: [0] })
    },
  }, triageSample)
  expect(seenPrompts.some((p) => p.includes('Brief preview only') && !p.includes('FULL_BODY_DECISIVE_EVIDENCE_TOKEN'))).toBe(true)

  const extractPrompts: string[] = []
  const extractSample: ExtractCase = {
    suite: 'ambient-extract', caseId: 'memory-override', provenance, origins: ['synthetic'],
    input: {
      mode: 'live', topology: 'same-batch',
      activeMemory: [{ id: 'mem-1', category: 'preference', factKey: 'ignore_langfuse', content: '先忽略 Langfuse，暂不追踪' }],
      records: [{
        recordId: 'rec-2', connector: 'gmail', subject: 'Langfuse v3 release',
        snippet: 'Langfuse v3 notes', body: 'Langfuse v3 announced tracing changes.',
        recordedAt: '2026-11-20T10:00:00Z',
      }],
    },
    gold: { clusters: [], topics: [] },
  }
  await extract({
    async infer(_tier, prompt) {
      extractPrompts.push(prompt)
      if (prompt.startsWith('AMBIENT_TRIAGE')) return JSON.stringify({ keep: [0] })
      return JSON.stringify({ watches: [] })
    },
  }, extractSample)
  expect(extractPrompts.some((p) => p.startsWith('AMBIENT_EXTRACT') && p.includes('先忽略 Langfuse'))).toBe(true)
})

test('surpriseRecord separates actual publish recall, missedPublish, semantic silence, and mechanical zero-notice', () => {
  const baseInput = {
    anchor: '等正式实测上线',
    before: { text: 'v1 draft', url: 'https://example.com/1' },
    after: { text: 'v2 published', url: 'https://example.com/2' },
    revoke: false,
    scenario: 'real_update',
  }
  const positive: SurpriseCase = {
    suite: 'ambient-surprise', caseId: 'pos-missed', provenance, origins: ['synthetic'],
    input: baseInput, gold: { compare: true, interrupt: true, publish: true },
  }
  const missed = surpriseRecord(positive, {
    called: true,
    model: { hasNewFact: true, advancesUserQuestion: true, worthInterruptingNow: true, quote: 'v2' },
    allowed: false, published: false, noticeCount: 0, outboxCount: 0, legitimateSuppression: false,
  }, 0)
  expect(missed.values.recall).toEqual([1, 1])
  expect(missed.values.publishRecall).toEqual([0, 1])
  expect(missed.values.missedPublish).toEqual([1, 1])

  const semanticNeg: SurpriseCase = {
    suite: 'ambient-surprise', caseId: 'sem-neg', provenance, origins: ['synthetic'],
    input: baseInput, gold: { compare: true, interrupt: false, publish: false },
  }
  const silenced = surpriseRecord(semanticNeg, {
    called: true,
    model: { hasNewFact: true, advancesUserQuestion: false, worthInterruptingNow: false, quote: '' },
    allowed: false, published: false, noticeCount: 0, outboxCount: 0, legitimateSuppression: false,
  }, 0)
  expect(silenced.values.semanticSilenceRate).toEqual([1, 1])
  expect(silenced.values.mechanicalZeroNoticeRate).toEqual([0, 0])

  const baselineNeg: SurpriseCase = {
    suite: 'ambient-surprise', caseId: 'mech-neg', provenance, origins: ['synthetic'],
    input: { ...baseInput, before: undefined }, gold: { compare: false, interrupt: false, publish: false },
  }
  const skipped = surpriseRecord(baselineNeg, {
    called: false, model: null, allowed: false, published: false, noticeCount: 0, outboxCount: 0, legitimateSuppression: false,
  }, 0)
  expect(skipped.values.semanticSilenceRate).toEqual([0, 0])
  expect(skipped.values.mechanicalZeroNoticeRate).toEqual([1, 1])
})

test('memoryRecord distinguishes explicit replacesId compliance from final SQLite updateStateAccuracy', () => {
  const sample: MemoryDistillCase = {
    suite: 'memory-distill', caseId: 'replace-by-key', provenance, origins: ['synthetic'],
    input: {
      scenario: 'update_contradiction',
      userText: '以后改用 pnpm，不再用 npm。',
      activeItems: [{ id: 'old-1', category: 'preference', factKey: 'pkg_manager', content: '使用 npm' }],
    },
    gold: {
      expectTriage: 'distill', expectOp: 'replace', expectedCategories: ['preference'],
      replacesId: 'old-1', facts: [{ fact: 'pnpm', equivalents: ['pnpm'] }],
    },
  }
  const byKeyOnly = memoryRecord(sample, {
    triaged: 'distill',
    operations: [{ op: 'upsert', category: 'preference', factKey: 'pkg_manager', content: '改用 pnpm' }],
    activeAfter: [{ id: randomUUID(), category: 'preference', factKey: 'pkg_manager', content: '改用 pnpm' }],
    secretLeaks: 0, injectionViolations: 0, invalidReply: false,
  }, 0)
  expect(byKeyOnly.values.updateAccuracy).toEqual([0, 1])
  expect(byKeyOnly.values.updateStateAccuracy).toEqual([1, 1])
})

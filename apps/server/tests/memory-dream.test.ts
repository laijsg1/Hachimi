import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import {
  claimDream,
  commitDream,
  dreamDue,
  hasDreamPendingCorpus,
  maxDreamHumanBytes,
  memoryPressureRatio,
  releaseDream,
} from '../src/db/memory-dream.ts'
import { recordHumanMemoryMessage, readMemory } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import type { MemoryPipelineEvent } from '../src/memory-pipeline-telemetry.ts'
import { runDream } from '../src/services/memory-dream.ts'
import { createMemoryCoordinator } from '../src/services/memory-coordinator.ts'
import { createVaultStore } from '../src/security/vault-store.ts'

const now = Date.UTC(2026, 11, 8)
const redact = (s: string) => s
function message(db: ReturnType<typeof openDatabase>, sessionId: string, text: string, reviewed = true) {
  const m = insertTimelineMessage(db, { id: randomUUID(), sessionId, role: 'user', text, turnId: null, localId: null,
    attachments: [], createdAtMs: now - 900_000 })
  recordHumanMemoryMessage(db, m.id)
  if (reviewed) db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq=? WHERE session_id=?').run(m.seq, sessionId)
  return m
}

it('synthesizes a cross-session habit, resolves a contradiction and advances only included prefixes', async () => {
  using db = openDatabase(':memory:')
  const ids = Array.from({ length: 4 }, (_, i) => createSession(db, 'conversation ' + i, now).id).sort()
  const signals = ['先让 Opus 看改动', '部署前再用 Opus 审一遍', '现在默认使用 pnpm']
  for (const [i, id] of ids.slice(0, 3).entries()) message(db, id, signals[i]!)
  // 4 messages of ~7.2 KB each -> 3 fit within 24 KiB pass 1 while the 4th overflows to pass 2.
  const overflowTag = 'OVERFLOW_PASS_2_'
  for (let i = 0; i < 3; i++) message(db, ids[i]!, '茶'.repeat(2400))
  message(db, ids[3]!, 'Session 3 warmup signal')
  message(db, ids[3]!, overflowTag + '茶'.repeat(2400))
  message(db, ids[1]!, 'unreviewed', false)
  commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: '默认使用 npm' }], {
    now, snapshotRevision: 1, author: { kind: 'router' }, redact,
  })
  expect(dreamDue(db, now - 1)).toBe(false)
  expect(dreamDue(db, now)).toBe(true)
  const result = await runDream(db, { now: () => now, shutdown: new AbortController().signal, vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    channel: { async infer(tier, prompt, _signal, _usage, lane) {
      expect([tier, lane]).toEqual(['neon', 'background'])
      for (const text of [...signals, '2026-12-08', 'Orient', 'Gather Cross-Session Signal', 'Consolidate','Prune','[u1]']) expect(prompt).toContain(text)
      expect(prompt).not.toContain('unreviewed')
      expect(prompt).not.toContain(overflowTag)
      return JSON.stringify({ operations: [{ op: 'add', bucket: 'user', content: '变更或部署前用 Opus 审查' },
        { op: 'replace', bucket: 'user', targets: ['u1'], content: '默认使用 pnpm' }] })
    } },
  })
  expect(result).toBe(2)
  expect(readMemory(db).items.map(i => i.content).sort()).toEqual(['变更或部署前用 Opus 审查','默认使用 pnpm'])
  expect(readMemory(db).lastDreamAtMs).toBe(now)
  expect(dreamDue(db, now)).toBe(false)
  const next = claimDream(db, now)!
  expect(next.groups).toHaveLength(1)
  expect(next.groups[0]).toMatchObject({ session: ids[3], fromSeq: 1, toSeq: 2 })
  expect(next.groups[0]!.messages[0]!.human).toContain(overflowTag)
  releaseDream(db, next.token)
})

it('fences overlapping Dreams, rejects forget and leaves the corpus unconsumed on a concurrent forget', async () => {
  using db = openDatabase(':memory:')
  const id = createSession(db, 'primary', now).id
  message(db, id, 'one')
  expect(dreamDue(db, now)).toBe(false)
  commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'private' }], {
    now, snapshotRevision: 1, author: { kind: 'router' }, redact,
  })
  const first = claimDream(db, now)!
  expect(claimDream(db, now)).toBeUndefined()
  const current = claimDream(db, now + 300_000)!
  expect(commitDream(db, first, [], now + 300_000, redact)).toBe('lost')
  releaseDream(db, first.token)
  forgetMemoryItem(db, 'u1', now)
  expect(commitDream(db, current, [{ op: 'add', bucket: 'user', content: 'stale' }], now + 300_000, redact)).toBe('retry')
  releaseDream(db, current.token)
  await expect(runDream(db, { now: () => now, shutdown: new AbortController().signal, vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    channel: { async infer() { return '{"operations":[{"op":"forget","bucket":"user","targets":["u1"]}]}' } },
  })).rejects.toThrow('memory_model_output_invalid')
  expect(readMemory(db)).toMatchObject({ revision: 3, items: [] })
  expect(readMemory(db).lastDreamAtMs).toBeUndefined()
  expect(db.prepare('SELECT dreamed_through_seq FROM memory_review_watermarks WHERE session_id=?').get(id)?.dreamed_through_seq).toBe(0)
})

it('requires daily cadence plus fresh reviewed activity or byte pressure, even on the first run', () => {
  using db = openDatabase(':memory:')
  const id = createSession(db, 'primary', now).id
  for (let i = 0; i < 14; i++) message(db, id, 'entry ' + i)
  expect(dreamDue(db, now)).toBe(false)
  message(db, id, 'fifteen')
  expect(dreamDue(db, now)).toBe(true)
  const snapshot = claimDream(db, now)!
  commitDream(db, snapshot, [], now, redact)
  releaseDream(db, snapshot.token)
  expect(dreamDue(db, now + 86_400_000)).toBe(false)
  for (let i = 0; i < 7; i++) {
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'a'.repeat(450) + i }],
      { now, snapshotRevision: readMemory(db).revision, author: { kind: 'router' }, redact })
  }
  expect(dreamDue(db, now + 86_399_999)).toBe(false)
  expect(dreamDue(db, now + 86_400_000)).toBe(true)
})

it('serializes startup recovery, overlapping product consolidations and Dream on one lane', async () => {
  using db = openDatabase(':memory:')
  const id = createSession(db, 'primary', now).id
  const text = randomUUID()
  message(db, id, text, false)
  db.prepare('DELETE FROM memory_review_watermarks WHERE session_id=?').run(id)
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const prompts: string[] = []
  let running = 0
  const coordinator = createMemoryCoordinator(db, {
    now: () => now, shutdown: new AbortController().signal, isIdle: () => false, publish() {},
    vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    channel: { async infer(tier, prompt, _signal, _usage, lane) {
      if (prompt.startsWith('CHAT_FAST_RADAR_GATE')) return '{"decision":"skip"}'
      if (prompt.startsWith('CHAT_RADAR_DREAM')) return '{"candidateUpserts":[],"resolutions":[]}'
      expect(lane).toBe('background')
      expect(++running).toBe(1)
      prompts.push(prompt)
      if (tier === 'hydrogen') { started.resolve(); await gate.promise }
      running--
      return tier === 'hydrogen' ? '{"decision":"skip"}' : '{"operations":[]}'
    } },
  })
  try {
    await started.promise
    const first = coordinator.consolidate()
    const second = coordinator.consolidate()
    gate.resolve()
    await Promise.all([first, second])
    expect(first).toBe(second)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain(text)
    expect(db.prepare('SELECT dreamed_through_seq,reviewed_through_seq FROM memory_review_watermarks').get())
      .toEqual({ dreamed_through_seq: 1, reviewed_through_seq: 1 })
  } finally { gate.resolve(); await coordinator.close() }
})

it('retries once on invalid Dream reply and defers cleanly on repeated invalid or unavailable replies', async () => {
  using db = openDatabase(':memory:')
  const id = createSession(db, 'primary', now).id
  message(db, id, '记住我平时写 TypeScript 默认用 pnpm', true)
  let dreamCalls = 0
  let mode: 'retry_then_ok' | 'always_invalid' | 'unavailable' = 'retry_then_ok'
  const coordinator = createMemoryCoordinator(db, {
    now: () => now, shutdown: new AbortController().signal, isIdle: () => false, publish() {},
    vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    channel: { async infer(_tier, prompt, _signal, _usage, _lane) {
      if (prompt.startsWith('CHAT_RADAR_DREAM')) return '{"candidateUpserts":[],"resolutions":[]}'
      dreamCalls++
      if (mode === 'unavailable') return undefined
      if (mode === 'always_invalid') return 'Sorry, I cannot output JSON here.'
      return dreamCalls === 1
        ? '{"operations":[{"op":"forget","bucket":"user","targets":["u1"]}]}'
        : '{"operations":[{"op":"add","bucket":"user","content":"默认用 pnpm"}]}'
    } },
  })
  try {
    const retried = await coordinator.consolidate()
    expect(retried.result.dream).toBe(1)
    expect(dreamCalls).toBe(2)
    expect(readMemory(db).items.map(i => i.content)).toEqual(['默认用 pnpm'])

    mode = 'always_invalid'
    dreamCalls = 0
    const invalid = await coordinator.consolidate()
    expect(invalid.result.dream).toBe('deferred')
    expect(dreamCalls).toBe(2)

    mode = 'unavailable'
    dreamCalls = 0
    const unavailable = await coordinator.consolidate()
    expect(unavailable.result.dream).toBe('deferred')
    expect(dreamCalls).toBe(1)
  } finally { await coordinator.close() }
})

it('excludes forgotten-only sessions from Dream sessions/sessionCount, requires same-habit cross-session evidence, and aligns memoryPressureRatio', async () => {
  using db = openDatabase(':memory:')
  const activeSession = createSession(db, 'active', now).id
  const forgottenSession = createSession(db, 'forgotten', now).id
  message(db, activeSession, 'Single active session note', true)
  const forgottenMsg = message(db, forgottenSession, 'Private note to forget', true)
  commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'Private note to forget' }], {
    now, snapshotRevision: 1, author: { kind: 'router', sourceMessageId: forgottenMsg.id }, redact,
  })
  forgetMemoryItem(db, 'u1', now)

  const prompts: string[] = []
  const runOnce = async (at: number) => runDream(db, {
    now: () => at,
    shutdown: new AbortController().signal,
    vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    channel: {
      async infer(_tier, prompt) {
        prompts.push(prompt)
        return '{"operations":[]}'
      },
    },
  })
  expect(await runOnce(now)).toBe(0)
  const [prefix1, raw1] = [prompts[0]!.slice(0, prompts[0]!.indexOf('\n')), prompts[0]!.slice(prompts[0]!.indexOf('\n') + 1)]
  expect(prefix1).not.toContain('sessionCount >= 2')
  expect(prefix1).toContain('distinct sessionIds')
  expect(prefix1).toContain(`>=${Math.round(memoryPressureRatio * 100)}% full`)
  const parsed1 = JSON.parse(raw1) as { sessionCount: number; pressureBuckets: string[]; sessions: { sessionId: string }[] }
  expect(parsed1).toMatchObject({ sessionCount: 1, pressureBuckets: [] })
  expect(parsed1.sessions.map(s => s.sessionId)).toEqual([activeSession])
  // Forgotten-only session watermark still advances cleanly on commit.
  expect(db.prepare('SELECT dreamed_through_seq FROM memory_review_watermarks WHERE session_id=?').get(forgottenSession)?.dreamed_through_seq)
    .toBe(forgottenMsg.seq)

  // Fill user bucket between 80% and 85% -> neither dreamDue nor pressureBuckets should trip.
  for (let i = 0; i < 6; i++) {
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'a'.repeat(480) + i }],
      { now, snapshotRevision: readMemory(db).revision, author: { kind: 'router' }, redact })
  }
  const midBudget = readMemory(db).budgets!.user
  expect(midBudget.usedBytes / midBudget.limitBytes).toBeGreaterThan(0.8)
  expect(midBudget.usedBytes / midBudget.limitBytes).toBeLessThan(memoryPressureRatio)
  expect(dreamDue(db, now + 86_400_000)).toBe(false)
  expect(await runOnce(now + 86_400_000)).toBe(0)
  expect(JSON.parse(prompts[1]!.slice(prompts[1]!.indexOf('\n') + 1)).pressureBuckets).toEqual([])

  // Cross 85% -> both dreamDue and pressureBuckets trigger together, and static prefix stays byte-identical.
  commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'b'.repeat(260) }],
    { now, snapshotRevision: readMemory(db).revision, author: { kind: 'router' }, redact })
  expect(dreamDue(db, now + 2 * 86_400_000)).toBe(true)
  const second = createSession(db, 'second', now).id
  message(db, activeSession, 'Cross-session habit evidence A', true)
  message(db, second, 'Cross-session habit evidence B', true)
  expect(await runOnce(now + 2 * 86_400_000)).toBe(0)
  const prefix3 = prompts[2]!.slice(0, prompts[2]!.indexOf('\n'))
  expect(prefix3).toBe(prefix1)
  expect(JSON.parse(prompts[2]!.slice(prompts[2]!.indexOf('\n') + 1))).toMatchObject({ sessionCount: 2, pressureBuckets: ['user'] })
})

it('shares one bounded preemption budget across review and Dream and defers immediately when unavailable', async () => {
  vi.useFakeTimers()
  try {
    using db = openDatabase(':memory:')
    const id = createSession(db, 'primary', now).id
    const m = insertTimelineMessage(db, { id: randomUUID(), sessionId: id, role: 'user', text: 'Prefer terse PR summaries',
      turnId: null, localId: null, attachments: [], createdAtMs: now })
    recordHumanMemoryMessage(db, m.id)
    let reviewPreempts = 0
    let reviewDoneAt = 0
    let dreamAttempts = 0
    let channelAvailable = true
    const coordinator = createMemoryCoordinator(db, {
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => false,
      publish() {},
      consolidatePreemptWaitMs: 5_000,
      vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
      channel: {
        available: () => channelAvailable,
        async infer() { return '{"operations":[]}' },
        async inferResult(tier, _prompt, _signal, usage, lane) {
          expect(lane).toBe('background')
          if (_prompt.startsWith('CHAT_FAST_RADAR_GATE')) return { outcome: 'ok', text: '{"decision":"skip"}' }
          if (_prompt.startsWith('CHAT_RADAR_DREAM')) return { outcome: 'ok', text: '{"candidateUpserts":[],"resolutions":[]}' }
          if (usage.origin === 'memory_triage' && reviewPreempts < 3) {
            reviewPreempts++
            return { outcome: 'preempted' }
          }
          if (usage.origin === 'memory_triage') return { outcome: 'ok', text: '{"decision":"distill"}' }
          if (usage.origin === 'memory_extract' && tier === 'neon' && _prompt.includes('Review this completed conversation window')) {
            reviewDoneAt = Date.now()
            return { outcome: 'ok', text: '{"operations":[{"op":"add","bucket":"user","category":"response_style","content":"Prefer terse PR summaries"}]}' }
          }
          dreamAttempts++
          return { outcome: 'preempted' }
        },
      },
    })
    try {
      const startedAt = Date.now()
      let settledAt = 0
      const first = coordinator.consolidate().then(res => { settledAt = Date.now(); return res })
      await vi.advanceTimersByTimeAsync(10_000)
      const outcome = await first
      expect(outcome.result.reviewed).toBe(1)
      expect(outcome.result.applied).toBe(1)
      expect(outcome.result.dream).toBe('deferred')
      expect(reviewPreempts).toBe(3)
      // Review consumed >=2.8s of the single 5s budget; Dream only got the remaining <=2.2s slice.
      expect(reviewDoneAt - startedAt).toBeGreaterThanOrEqual(2_800)
      expect(settledAt - reviewDoneAt).toBeLessThanOrEqual(2_200)
      expect(settledAt - startedAt).toBe(5_000)
      expect(dreamAttempts).toBeGreaterThanOrEqual(2)
      expect(dreamAttempts).toBeLessThanOrEqual(4)

      // Unavailable channel must defer Dream immediately without waiting or invoking inferResult.
      channelAvailable = false
      dreamAttempts = 0
      const offlineStart = Date.now()
      const offline = await coordinator.consolidate()
      expect(offline.result.dream).toBe('deferred')
      expect(dreamAttempts).toBe(0)
      expect(Date.now() - offlineStart).toBe(0)
    } finally { await coordinator.close() }
  } finally { vi.useRealTimers() }
})

it('enforces source-ID grounding guard in Dream while preserving pure snapshot consolidation when sourceMessageIds is omitted', async () => {
  using db = openDatabase(':memory:')
  const s1 = createSession(db, 'dream-s1', now).id
  const s2 = createSession(db, 'dream-s2', now).id
  const m1 = message(db, s1, 'I always run pnpm verify before pushing', true)
  const m2 = message(db, s2, 'Remember to run pnpm verify before opening PRs', true)
  commitMemoryEdits(db, [
    { op: 'add', bucket: 'user', category: 'preference', content: 'Uses dark theme in terminal' },
    { op: 'add', bucket: 'user', category: 'preference', content: 'Prefers dark mode for CLI tools' },
    { op: 'add', bucket: 'user', category: 'user_profile', content: 'Based in Kyoto' },
  ], { now, snapshotRevision: 1, author: { kind: 'router' }, redact })

  const applied = await runDream(db, {
    now: () => now,
    shutdown: new AbortController().signal,
    vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    channel: {
      async infer(_tier, prompt) {
        expect(prompt).toContain('explicit new constraint limiting applicability')
        expect(prompt).toContain('circumstantial, temporary, or ambiguous remarks')
        return JSON.stringify({
          operations: [
            // Ungrounded bogus source IDs on replace & add -> MUST be dropped!
            { op: 'replace', bucket: 'user', targets: ['u3'], content: 'Moved to Osaka', sourceMessageIds: ['nonexistent'] },
            { op: 'add', bucket: 'user', category: 'preference', content: 'Hallucinated habit', sourceMessageIds: ['nonexistent'] },
            // Pure snapshot duplicate consolidation with omitted sourceMessageIds -> MUST succeed!
            { op: 'replace', bucket: 'user', targets: ['u1', 'u2'], content: 'Prefers dark theme in terminal and CLI tools' },
            // Grounded cross-session habit with valid sourceMessageIds -> MUST succeed!
            { op: 'add', bucket: 'user', category: 'preference', content: 'Runs pnpm verify before pushing or opening PRs', sourceMessageIds: [m1.id, m2.id] },
          ],
        })
      },
    },
  })

  expect(applied).toBe(2)
  const items = readMemory(db).items
  expect(items.map(i => i.content).sort()).toEqual([
    'Based in Kyoto',
    'Prefers dark theme in terminal and CLI tools',
    'Runs pnpm verify before pushing or opening PRs',
  ])
  const habit = items.find(i => i.content === 'Runs pnpm verify before pushing or opening PRs')!
  expect(db.prepare('SELECT message_id FROM memory_item_sources WHERE item_id=? ORDER BY message_id').all(habit.id))
    .toEqual([{ message_id: m1.id }, { message_id: m2.id }].sort((a, b) => a.message_id.localeCompare(b.message_id)))
})

it('clips 25 KB pasted logs post-redaction to 8 KiB head+tail with JSON byte accounting and emits clippedHumanMessages telemetry without starving peers', async () => {
  using db = openDatabase(':memory:')
  const sLog = createSession(db, 'log-session', now).id
  const sPeer = createSession(db, 'peer-session', now).id
  const secret = 'secret-dream-' + randomUUID()
  const pastedLog = 'HEAD_LOG_LINE ' + 'L'.repeat(12_000) + secret + 'R'.repeat(12_000) + ' TAIL_LOG_LINE'
  const logMsg = message(db, sLog, pastedLog, true)
  const peerMsg = message(db, sPeer, 'Always keep dark mode enabled in Vim', true)

  // Verify JSON-escaped byte accounting: lots of quotes/backslashes expand in JSON, yet budget stays respected.
  const sEscape = createSession(db, 'escape-session', now).id
  const quoteHeavy = '"'.repeat(4000)
  message(db, sEscape, quoteHeavy, true)

  const events: MemoryPipelineEvent[] = []
  let capturedInput: {
    sessions: Array<{ sessionId: string; messages: Array<{ id: string; human: string }> }>
  } | undefined

  const committedStats: Array<{ applied: number; watermarksAdvanced: number }> = []
  const applied = await runDream(db, {
    now: () => now,
    shutdown: new AbortController().signal,
    vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    credentials: [secret],
    memoryPipelineObserver: (event) => events.push(event),
    channel: {
      async infer(_tier, prompt) {
        expect(prompt).not.toContain(secret)
        capturedInput = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
        return '{"operations":[]}'
      },
    },
  }, {
    onCommitted: (stats) => committedStats.push(stats),
  })

  expect(applied).toBe(0)
  expect(committedStats).toEqual([{ applied: 0, watermarksAdvanced: 3 }])
  expect(hasDreamPendingCorpus(db)).toBe(false)

  const logPayload = capturedInput!.sessions.find(s => s.sessionId === sLog)!.messages.find(m => m.id === logMsg.id)!
  expect(Buffer.byteLength(logPayload.human)).toBeLessThanOrEqual(maxDreamHumanBytes)
  expect(logPayload.human).toContain('HEAD_LOG_LINE')
  expect(logPayload.human).toContain('…[已省略中间内容]…')
  expect(logPayload.human).toContain('TAIL_LOG_LINE')
  expect(logPayload.human).not.toContain(secret)

  // Normal peer message in the same pass was NOT starved by the 25 KB pasted log.
  const peerPayload = capturedInput!.sessions.find(s => s.sessionId === sPeer)!.messages.find(m => m.id === peerMsg.id)!
  expect(peerPayload.human).toBe('Always keep dark mode enabled in Vim')

  const committedEvent = events.find(e => e.stage === 'memory_dream' && e.outcome === 'committed')
  expect(committedEvent).toMatchObject({
    appliedCount: 0,
    watermarksAdvanced: 3,
    clippedHumanMessages: 1,
  })
})

it('reports watermarksAdvanced via onCommitted when applied is 0 and tracks hasDreamPendingCorpus accurately', async () => {
  using db = openDatabase(':memory:')
  const sessionId = createSession(db, 'progress-session', now).id
  expect(hasDreamPendingCorpus(db)).toBe(false)

  message(db, sessionId, 'Reviewed message with no durable edits', true)
  expect(hasDreamPendingCorpus(db)).toBe(true)

  const events: MemoryPipelineEvent[] = []
  const callbackCalls: Array<{ applied: number; watermarksAdvanced: number }> = []
  const applied = await runDream(db, {
    now: () => now,
    shutdown: new AbortController().signal,
    vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    memoryPipelineObserver: (event) => events.push(event),
    channel: {
      async infer() {
        return '{"operations":[]}'
      },
    },
  }, {
    onCommitted: (stats) => callbackCalls.push(stats),
  })

  expect(applied).toBe(0)
  expect(callbackCalls).toEqual([{ applied: 0, watermarksAdvanced: 1 }])
  expect(hasDreamPendingCorpus(db)).toBe(false)
  const committed = events.find(e => e.stage === 'memory_dream' && e.outcome === 'committed')!
  expect(committed).toMatchObject({ appliedCount: 0, watermarksAdvanced: 1 })
  expect(committed.clippedHumanMessages).toBeUndefined()
})

import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import {
  computeShiftedTimeline,
  IMPORT_PROVENANCE,
  importConversationHistoryInDb,
  listConversationImportsFromDb,
  probeRecallContextFromDb,
  readMemoryConsolidationStatusFromDb,
} from '../src/db/conversation-import.ts'
import { claimReview } from '../src/db/memory-review.ts'
import { readMemory } from '../src/db/memory-items.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import type { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { drainMemoryReviews } from '../src/services/memory-coordinator.ts'
import { runDream } from '../src/services/memory-dream.ts'
import {
  cloneConsistentSqliteSnapshot,
  createConsistentSqliteSnapshot,
  importConversationHistory,
  probeRecallContext,
  readMemoryConsolidationStatus,
} from '../src/services/conversation-import.ts'

it('imports chronological user->assistant turns authentically with L3 recall_context visibility and zero outbox noise', () => {
  using db = openDatabase(':memory:')
  const refNow = Date.UTC(2026, 11, 13, 12, 0, 0)

  const sessions = Array.from({ length: 16 }, (_, idx) => ({
    externalSessionId: `hist-s${idx + 1}`,
    title: `Session ${idx + 1}`,
    timestampMs: Date.UTC(2022, 0, 1 + idx * 5, 10, 0, 0),
    messages: [
      { role: 'user' as const, content: `Session ${idx + 1} user fact: project codename Zephyr-${idx + 1}` },
      { role: 'assistant' as const, content: `Acknowledged Zephyr-${idx + 1} details in session ${idx + 1}.` },
    ],
  }))

  const result = importConversationHistoryInDb(db, {
    importId: 'imp-chrono-1',
    sourceLabel: 'test:chrono',
    sessions,
    referenceNowMs: refNow,
  })

  expect(result.status).toBe('imported')
  expect(result.provenance).toBe(IMPORT_PROVENANCE)
  expect(result.turnCount).toBe(16)
  expect(result.userMessageCount).toBe(16)
  expect(result.assistantMessageCount).toBe(16)
  expect(result.archivedExchangeCount).toBe(16)
  expect(result.distillationCount).toBe(16)

  // Verify exact chronological ordering (user.seq < assistant.seq, NEVER reversed!)
  const rows = db.prepare(
    'SELECT id, turn_id, seq, role, text, created_at_ms FROM messages WHERE session_id = ? ORDER BY seq ASC',
  ).all(result.sessionId) as Array<{ id: string; turn_id: string | null; seq: number; role: string; text: string; created_at_ms: number }>
  expect(rows).toHaveLength(32)
  for (let i = 0; i < 16; i++) {
    const userRow = rows[i * 2]!
    const assistantRow = rows[i * 2 + 1]!
    expect(userRow.role).toBe('user')
    expect(assistantRow.role).toBe('assistant')
    expect(userRow.seq).toBeLessThan(assistantRow.seq)
    expect(userRow.turn_id).toBeTruthy()
    expect(assistantRow.turn_id).toBe(userRow.turn_id)
    expect(assistantRow.created_at_ms).toBeGreaterThanOrEqual(userRow.created_at_ms)
  }

  // Verify archived_exchanges & context_checkpoints populated via authentic production settleContextEntry
  const archived = db.prepare(
    'SELECT user_message_id, user_seq, settled_seq, user_excerpt, assistant_excerpt, folded_in_checkpoint FROM archived_exchanges WHERE session_id = ? ORDER BY user_seq ASC',
  ).all(result.sessionId) as Array<{
    user_message_id: string
    user_seq: number
    settled_seq: number
    user_excerpt: string
    assistant_excerpt: string
    folded_in_checkpoint: number
  }>
  expect(archived).toHaveLength(16)
  expect(archived[0]!.user_excerpt).toContain('Zephyr-1')
  expect(archived[0]!.assistant_excerpt).toContain('Acknowledged Zephyr-1')
  expect(archived[0]!.settled_seq).toBeGreaterThan(archived[0]!.user_seq)
  // First 4 exchanges folded past hotExchanges=12, last 12 remain unfolded
  expect(archived.filter((a) => a.folded_in_checkpoint === 1)).toHaveLength(4)
  expect(archived.filter((a) => a.folded_in_checkpoint === 0)).toHaveLength(12)

  // Verify L3 recall_context finds the earliest folded exchange through real FTS5 + watermark boundary!
  const recalled = probeRecallContextFromDb(db, result.sessionId, { query: 'Zephyr-1' })
  expect(recalled.rows.length).toBeGreaterThanOrEqual(1)
  expect(String(recalled.rows[0]!.title)).toContain('Zephyr-1')
  expect(String(recalled.rows[0]!.body)).toContain('Acknowledged Zephyr-1')

  // Verify Reviewer claimReview pairs the user message with its following assistant reply
  const reviewWindow = claimReview(db, result.sessionId, refNow, 'consolidate')
  expect(reviewWindow).toBeDefined()
  expect(reviewWindow!.messages[0]!.text).toContain('Zephyr-1')
  expect(reviewWindow!.messages[0]!.reply).toContain('Acknowledged Zephyr-1')

  // Zero spurious push outbox entries created by historical import
  const outboxCount = Number(db.prepare('SELECT count(*) AS cnt FROM delivery_outbox').get()?.cnt ?? 0)
  expect(outboxCount).toBe(0)

  // Idempotent repeat import returns already_imported without duplicating rows
  const repeat = importConversationHistoryInDb(db, {
    importId: 'imp-chrono-1',
    sourceLabel: 'test:chrono',
    sessions,
    referenceNowMs: refNow,
  })
  expect(repeat.status).toBe('already_imported')
  expect(listConversationImportsFromDb(db)).toHaveLength(1)
  expect(Number(db.prepare('SELECT count(*) AS cnt FROM messages WHERE session_id = ?').get(result.sessionId)?.cnt)).toBe(32)
})

it('rejects system-role messages and never merges turns across session boundaries', () => {
  using db = openDatabase(':memory:')
  expect(() =>
    importConversationHistoryInDb(db, {
      sessions: [
        {
          // @ts-expect-error verifying runtime rejection of disallowed system role
          messages: [{ role: 'system', content: 'Leaked persona profile' }],
        },
      ],
    }),
  ).toThrow()

  const result = importConversationHistoryInDb(db, {
    sessions: [
      {
        externalSessionId: 's1',
        messages: [
          { role: 'user', content: 'Unanswered user turn in session 1' },
          { role: 'user', content: '   ' }, // empty skipped
        ],
      },
      {
        externalSessionId: 's2',
        messages: [
          { role: 'assistant', content: 'Leading assistant greeting in session 2' },
          { role: 'user', content: 'Follow-up in session 2' },
          { role: 'assistant', content: 'Part 1 reply' },
          { role: 'assistant', content: 'Part 2 reply' },
        ],
      },
    ],
    referenceNowMs: Date.UTC(2026, 11, 13, 12, 0, 0),
  })

  expect(result.skippedEmptyMessages).toBe(1)
  expect(result.turnCount).toBe(2)
  expect(result.archivedExchangeCount).toBe(3) // 2 user exchanges + 1 standalone assistant

  const archived = db.prepare(
    'SELECT entry_kind, user_excerpt, assistant_excerpt FROM archived_exchanges WHERE session_id = ? ORDER BY user_seq ASC',
  ).all(result.sessionId) as Array<{ entry_kind: string; user_excerpt: string; assistant_excerpt: string }>

  expect(archived[0]).toEqual({
    entry_kind: 'exchange',
    user_excerpt: 'Unanswered user turn in session 1',
    assistant_excerpt: '',
  })
  expect(archived[1]).toEqual({
    entry_kind: 'legacy',
    user_excerpt: '',
    assistant_excerpt: 'Leading assistant greeting in session 2',
  })
  expect(archived[2]).toEqual({
    entry_kind: 'exchange',
    user_excerpt: 'Follow-up in session 2',
    assistant_excerpt: 'Part 1 reply\nPart 2 reply',
  })
})

it('shifts 2020-2023 historical timestamps cleanly relative to now while preserving relative intervals and anchor deltas', () => {
  const refNow = Date.UTC(2026, 11, 13, 12, 0, 0)
  const s1Ts = Date.UTC(2020, 3, 24, 18, 15, 0)
  const s2Ts = Date.UTC(2022, 5, 15, 10, 30, 0)
  const anchorTs = Date.UTC(2022, 5, 20, 10, 30, 0) // exactly 5 days after s2

  const shifted = computeShiftedTimeline({
    sessions: [
      {
        timestampMs: s1Ts,
        messages: [
          { role: 'user', content: 'Based in Seattle' },
          { role: 'assistant', content: 'Got it.' },
        ],
      },
      {
        timestampMs: s2Ts,
        messages: [
          { role: 'user', content: 'Moved to Austin' },
          { role: 'assistant', content: 'Congrats!' },
        ],
      },
    ],
    referenceNowMs: refNow,
    anchorTimestampMs: anchorTs,
    shiftTimestamps: true,
  })

  expect(shifted.shiftedAnchorTimestampMs).toBe(refNow)
  // Exact inter-session interval preserved!
  const rawDelta = shifted.messages[2]!.rawTimestampMs - shifted.messages[0]!.rawTimestampMs
  const shiftedDelta = shifted.messages[2]!.shiftedTimestampMs - shifted.messages[0]!.shiftedTimestampMs
  expect(shiftedDelta).toBe(rawDelta)
  // Exact 5-day delta between session 2 start and question anchor preserved!
  expect(shifted.shiftedAnchorTimestampMs! - shifted.messages[2]!.shiftedTimestampMs).toBe(5 * 86_400_000)

  // Raw mode preserves original timestamps verbatim
  const unshifted = computeShiftedTimeline({
    sessions: [{ timestampMs: s1Ts, messages: [{ role: 'user', content: 'Hi' }] }],
    referenceNowMs: refNow,
    shiftTimestamps: false,
  })
  expect(unshifted.offsetMs).toBe(0)
  expect(unshifted.messages[0]!.shiftedTimestampMs).toBe(s1Ts)
})

it('drains Reviewer (>32 KiB) and Dream (>24 KiB) watermarks across multi-chunk histories even when applied===0', async () => {
  using db = openDatabase(':memory:')
  const refNow = Date.UTC(2026, 11, 13, 12, 0, 0)

  // Build >70 KiB of human messages across 25 sessions so Reviewer needs >=3 windows (>32 KiB)
  // and Dream needs >=3 passes (>24 KiB)!
  const sessions = Array.from({ length: 25 }, (_, i) => ({
    externalSessionId: `big-${i + 1}`,
    timestampMs: Date.UTC(2021, 0, 1 + i * 10, 9, 0, 0),
    messages: [
      { role: 'user' as const, content: `Session ${i + 1} detailed note: ` + 'x'.repeat(3_000) },
      { role: 'assistant' as const, content: `Noted session ${i + 1}.` },
    ],
  }))

  const imported = importConversationHistoryInDb(db, {
    sessions,
    referenceNowMs: refNow,
  })

  const initialStatus = readMemoryConsolidationStatusFromDb(db, imported.sessionId)
  expect(initialStatus.allReviewed).toBe(false)
  expect(initialStatus.allDreamed).toBe(false)
  expect(initialStatus.totalPendingReviewMessages).toBe(25)

  let hydrogenCalls = 0
  let dreamCalls = 0
  const seenDreamDates: string[] = []
  const infer = vi.fn<ModelTierChannel['infer']>(async (tier, prompt) => {
    if (tier === 'hydrogen') {
      hydrogenCalls += 1
      return '{"decision":"skip"}' // applied === 0!
    }
    dreamCalls += 1
    const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
      date: string
      sessions: Array<{ messages: Array<{ date: string }> }>
    }
    for (const s of payload.sessions) {
      for (const m of s.messages) seenDreamDates.push(m.date)
    }
    // Emit one durable memory on the final dream pass, 0 edits on earlier passes.
    if (dreamCalls === 1) {
      return JSON.stringify({ operations: [{ op: 'add', bucket: 'user', category: 'preference', content: 'Prefers concise summaries.' }] })
    }
    return '{"operations":[]}'
  })

  const deps = {
    channel: { infer },
    vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
    shutdown: new AbortController().signal,
    now: () => refNow,
  }

  // Drain all Reviewer windows (>32 KiB)
  const reviewRes = await drainMemoryReviews(db, deps, 'consolidate')
  expect(reviewRes.reviewed).toBeGreaterThanOrEqual(3)
  expect(reviewRes.applied).toBe(0)
  expect(hydrogenCalls).toBeGreaterThanOrEqual(3)

  const afterReview = readMemoryConsolidationStatusFromDb(db, imported.sessionId)
  expect(afterReview.allReviewed).toBe(true)
  expect(afterReview.allDreamed).toBe(false)
  expect(afterReview.totalPendingDreamMessages).toBe(25)

  // Drain Dream across multiple 24 KiB passes even when subsequent passes return 0 edits!
  let passes = 0
  while (!readMemoryConsolidationStatusFromDb(db, imported.sessionId).allDreamed) {
    passes += 1
    await runDream(db, deps)
    expect(passes).toBeLessThan(15)
  }
  expect(passes).toBeGreaterThanOrEqual(3)

  const finalStatus = readMemoryConsolidationStatusFromDb(db, imported.sessionId)
  expect(finalStatus.allReviewed).toBe(true)
  expect(finalStatus.allDreamed).toBe(true)
  expect(finalStatus.totalPendingReviewMessages).toBe(0)
  expect(finalStatus.totalPendingDreamMessages).toBe(0)
  expect(readMemory(db).items.map((i) => i.content)).toEqual(['Prefers concise summaries.'])

  // Verify Dream saw time-shifted recent dates (2026), NOT stale 2021 dates!
  expect(seenDreamDates.at(-1)?.startsWith('2026-12-')).toBe(true)
})

it('produces consistent isolated SQLite snapshots via VACUUM INTO with zero cross-query pollution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-conv-import-snap-'))
  try {
    const srcDbPath = join(dir, 'source.sqlite')
    const snapshotPath = join(dir, 'snapshot.sqlite')
    const probeAPath = join(dir, 'probe-a.sqlite')
    const probeBPath = join(dir, 'probe-b.sqlite')

    const imported = importConversationHistory(srcDbPath, {
      sourceLabel: 'snap-test',
      sessions: [
        {
          timestampMs: Date.UTC(2023, 4, 1, 10, 0, 0),
          messages: [
            { role: 'user', content: 'My favorite coffee shop is Blue Bottle in Hayes Valley.' },
            { role: 'assistant', content: 'Great choice!' },
          ],
        },
      ],
      referenceNowMs: Date.UTC(2026, 11, 13, 12, 0, 0),
    })

    await createConsistentSqliteSnapshot(srcDbPath, snapshotPath)
    await cloneConsistentSqliteSnapshot(snapshotPath, probeAPath)
    await cloneConsistentSqliteSnapshot(snapshotPath, probeBPath)

    // Mutate probeA (simulating Dim 1 query writing a new turn into probeA)
    importConversationHistory(probeAPath, {
      sessionId: imported.sessionId,
      importId: 'probe-a-mutation',
      sessions: [
        {
          messages: [
            { role: 'user', content: 'Probe A secret question' },
            { role: 'assistant', content: 'Probe A answer' },
          ],
        },
      ],
    })

    // Probe B and the original snapshot MUST NOT see Probe A's mutation
    const recallA = probeRecallContext(probeAPath, imported.sessionId, { query: 'Probe A secret' })
    const recallB = probeRecallContext(probeBPath, imported.sessionId, { query: 'Probe A secret' })
    const recallBase = probeRecallContext(probeBPath, imported.sessionId, { query: 'Blue Bottle' })
    const statusB = readMemoryConsolidationStatus(probeBPath, imported.sessionId)

    expect(recallA.rows).toHaveLength(1)
    expect(recallB.rows).toHaveLength(0)
    expect(recallBase.rows).toHaveLength(1)
    expect(statusB.sessions[0]!.maxMessageSeq).toBe(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

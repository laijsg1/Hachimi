import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { claimDream, commitDream, dreamDue, releaseDream } from '../src/db/memory-dream.ts'
import { recordHumanMemoryMessage, readMemory } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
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
}

it('synthesizes a cross-session habit, resolves a contradiction and advances only included prefixes', async () => {
  using db = openDatabase(':memory:')
  const ids = Array.from({ length: 3 }, (_, i) => createSession(db, 'conversation ' + i, now).id)
  const signals = ['先让 Opus 看改动', '部署前再用 Opus 审一遍', '现在默认使用 pnpm']
  for (const [i, id] of ids.entries()) message(db, id, signals[i]!)
  message(db, ids[0]!, '茶'.repeat(8300))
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
      expect(prompt).not.toContain('茶')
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
  expect(next.groups[0]).toMatchObject({ session: ids[0], fromSeq: 1, toSeq: 2 })
  expect(next.groups[0]!.messages[0]!.human).toHaveLength(8300)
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
    channel: { async infer(_tier, _prompt, _signal, _usage, _lane) {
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

it('passes sessionCount and pressureBuckets in Dream JSON while keeping the instruction prefix static', async () => {
  using db = openDatabase(':memory:')
  const id = createSession(db, 'primary', now).id
  message(db, id, '单会话普通消息', true)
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
  for (let i = 0; i < 7; i++) {
    commitMemoryEdits(db, [{ op: 'add', bucket: 'user', content: 'a'.repeat(450) + i }],
      { now, snapshotRevision: readMemory(db).revision, author: { kind: 'router' }, redact })
  }
  const second = createSession(db, 'second', now).id
  message(db, id, '跨会话习惯 A', true)
  message(db, second, '跨会话习惯 B', true)
  expect(await runOnce(now + 86_400_000)).toBe(0)
  expect(prompts).toHaveLength(2)
  const [prefix1, raw1] = [prompts[0]!.slice(0, prompts[0]!.indexOf('\n')), prompts[0]!.slice(prompts[0]!.indexOf('\n') + 1)]
  const [prefix2, raw2] = [prompts[1]!.slice(0, prompts[1]!.indexOf('\n')), prompts[1]!.slice(prompts[1]!.indexOf('\n') + 1)]
  expect(prefix1).toBe(prefix2)
  expect(JSON.parse(raw1)).toMatchObject({ sessionCount: 1, pressureBuckets: [] })
  expect(JSON.parse(raw2)).toMatchObject({ sessionCount: 2, pressureBuckets: ['user'] })
})

it('retries manual Dream preemption within budget and defers cleanly once exhausted', async () => {
  vi.useFakeTimers()
  try {
    using db = openDatabase(':memory:')
    const id = createSession(db, 'primary', now).id
    message(db, id, '已经过审的消息', true)
    let dreamAttempts = 0
    let alwaysPreempt = false
    const coordinator = createMemoryCoordinator(db, {
      now: () => now,
      shutdown: new AbortController().signal,
      isIdle: () => false,
      publish() {},
      consolidatePreemptWaitMs: 5_000,
      vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
      channel: {
        async infer() { return '{"operations":[]}' },
        async inferResult(_tier, _prompt, _signal, _usage, lane) {
          expect(lane).toBe('background')
          dreamAttempts++
          if (alwaysPreempt || dreamAttempts <= 5) return { outcome: 'preempted' }
          return { outcome: 'ok', text: '{"operations":[]}' }
        },
      },
    })
    try {
      const first = coordinator.consolidate()
      await vi.advanceTimersByTimeAsync(10_000)
      expect((await first).result.dream).toBe(0)
      expect(dreamAttempts).toBe(6)

      alwaysPreempt = true
      dreamAttempts = 0
      const second = coordinator.consolidate()
      await vi.advanceTimersByTimeAsync(10_000)
      expect((await second).result.dream).toBe('deferred')
      expect(dreamAttempts).toBeGreaterThanOrEqual(4)
    } finally { await coordinator.close() }
  } finally { vi.useRealTimers() }
})

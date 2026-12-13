import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { recordHumanMemoryMessage, readMemory } from '../src/db/memory-items.ts'
import { claimReview, finishReview, pendingReviewSessions, windowBytes } from '../src/db/memory-review.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { claimDream, commitDream } from '../src/db/memory-dream.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import type { RouterAcpExecutor } from '../src/acp/router-acp-executor.ts'
import { createMemoryBudget, gatewayReserveBytes } from '../src/services/memory-budget.ts'
import { drainMemoryReviews } from '../src/services/memory-coordinator.ts'
import { MemoryModelUnavailable, resolveWindowEdits } from '../src/services/memory-reviewer.ts'

type Db = ReturnType<typeof openDatabase>
const now = 700_000
const redact = (s: string) => s
const add = (content: string) => ({ op: 'add', bucket: 'user', content } as const)
function human(db: Db, sessionId: string, text = randomUUID().toString(), at = 1) {
  const id = randomUUID()
  insertTimelineMessage(db, { id, sessionId, role: 'user', text, turnId: null, localId: null, attachments: [], createdAtMs: at })
  recordHumanMemoryMessage(db, id)
  return id
}
const deps = (infer: ModelTierChannel['infer']) => ({ channel: { infer }, vault: createVaultStore('/tmp', '/tmp/' + randomUUID()),
  shutdown: new AbortController().signal, now: () => now })

it('rejects overlapping open jobs and fences an expired lease including after reclaim', () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  human(db, id)
  const first = claimReview(db, id, now)!
  expect(() => db.prepare(`INSERT INTO memory_review_jobs(session_id,from_seq,to_seq,trigger_reason,status,created_at_ms,updated_at_ms)
    VALUES(?,0,2,'turns','pending',1,1)`).run(id)).toThrow(/UNIQUE/u)
  expect(claimReview(db, id, now)).toBeUndefined()
  const later = now + 300_000
  expect(finishReview(db, first, [add('old')], later, redact)).toBe('lost')
  const next = claimReview(db, id, later)!
  expect(next.job.lease_token).toBe(first.job.lease_token + 1)
  expect(finishReview(db, first, [add('old')], later, redact)).toBe('lost')
  expect(finishReview(db, next, [add('new')], later, redact)).toBe(1)
  expect(readMemory(db).items.map(i => i.content)).toEqual(['new'])
})

it('rolls back edits and events when the watermark CAS fails', () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  human(db, id)
  const job = claimReview(db, id, now)!
  db.prepare('UPDATE memory_review_watermarks SET reviewed_through_seq=? WHERE session_id=?').run(job.job.to_seq, id)
  expect(() => finishReview(db, job, [add('stale')], now, redact)).toThrow('watermark_conflict')
  expect(readMemory(db)).toMatchObject({ revision: 1, items: [] })
  expect(db.prepare('SELECT count(*) AS n FROM memory_events').get()?.n).toBe(0)
})

it('discards a conflicted merge group, and retries the entire batch after a concurrent forget', () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  const write = (edits: Parameters<typeof commitMemoryEdits>[1]) => commitMemoryEdits(db, edits,
    { snapshotRevision: readMemory(db).revision, now, redact, author: { kind: 'router' } })
  write([add('alpha'), add('beta')])
  human(db, id)
  const job = claimReview(db, id, now)!
  write([{ op: 'replace', targets: ['u1'], bucket: 'user', content: 'gamma' }])
  expect(finishReview(db, job, [{ op: 'replace', targets: ['u1','u2'], bucket: 'user', content: 'stale' }, add('fresh')], now, redact)).toBe(1)
  expect(readMemory(db).items.map(i => i.content).sort()).toEqual(['beta', 'fresh', 'gamma'])
  human(db, id)
  const stale = claimReview(db, id, now)!
  forgetMemoryItem(db, 'u2', now)
  expect(finishReview(db, stale, [add('do not revive')], now, redact)).toBe('retry')
  expect(db.prepare('SELECT status FROM memory_review_jobs WHERE id=?').get(stale.job.id)?.status).toBe('pending')
  const next = claimReview(db, id, now)!
  expect(next.job.from_seq).toBe(stale.job.from_seq)
  expect(next.memory.items.some(i => i.content === 'beta')).toBe(false)
  expect(finishReview(db, next, [], now, redact)).toBe(0)
})

it('respects per-session activity, live turns and compact nudge, and bounds the assistant context', () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  const other = createSession(db, 'other', 1).id
  human(db, other, 'other', now)
  const admitted = admitPrimaryMessage(db, id, { localId: 'test', text: 'fact' },
    { now: 1, deterministic: false, runEpoch: 'e', desktop: false, maxPromptBytes: 32_768 })
  expect(admitted.result).toBe('created')
  expect(claimReview(db, id, now, 'compact')).toBeUndefined()
  const task = claimTask(db, id, 'router', 'e', 2000)!
  const reply = '回答🍵'.repeat(250)
  completeTask(db, task, 'completed', now - 1000, null, { text: reply, attachments: [] })
  expect(claimReview(db, id, now)).toBeUndefined()
  expect(claimReview(db, other, now)).toBeUndefined()
  expect(claimReview(db, other, now + 600_000)?.messages[0]?.text).toBe('other')
  const window = claimReview(db, id, now, 'compact')!
  expect(window.messages[0]!.replyBytes).toBe(1024)
})

it('splits the 10-turn trigger into bounded serial windows including a short tail; Hydrogen sees human text only', async () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, now)
  for (let i = 0; i < 9; i++) human(db, id, 'a' + i, now)
  expect(claimReview(db, id, now)).toBeUndefined()
  for (let i = 9; i < 61; i++) human(db, id, String(i) + '茶'.repeat(500), now)
  const sizes: number[] = []
  const infer = vi.fn<ModelTierChannel['infer']>(async (tier, prompt, _signal, _usage, lane) => {
    expect([tier, lane]).toEqual(['hydrogen', 'background'])
    const texts = JSON.parse(prompt.split('\n').at(-1)!) as string[]
    expect(texts.every(s => typeof s === 'string')).toBe(true)
    sizes.push(texts.length)
    expect(texts.length).toBeLessThanOrEqual(30)
    expect(Buffer.byteLength(texts.join(''))).toBeLessThanOrEqual(windowBytes)
    return '{"decision":"skip"}'
  })
  await drainMemoryReviews(db, deps(infer))
  expect(sizes.reduce((a,b) => a+b, 0)).toBe(61)
  expect(pendingReviewSessions(db)).toEqual([])
})

it('preserves preempted jobs and skips only after two invalid model replies across retries', async () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  human(db, id)
  const run = (reply?: string) => drainMemoryReviews(db, deps(async () => reply))
  await expect(run()).rejects.toThrow('unavailable')
  expect(db.prepare('SELECT status,invalid_replies FROM memory_review_jobs').get()).toEqual({ status: 'pending', invalid_replies: 0 })
  expect(await run('{oops')).toMatchObject({ reviewed: 1, skipped: 1 })
  expect(db.prepare('SELECT status,attempts,invalid_replies FROM memory_review_jobs').get())
    .toEqual({ status: 'skipped', attempts: 3, invalid_replies: 2 })
  expect(pendingReviewSessions(db)).toEqual([])
})

it('recovers an eligible short tail even if the process stops immediately after the first commit', () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, now)
  for (let i = 0; i < 32; i++) human(db, id, 'turn ' + i, now)
  const first = claimReview(db, id, now)!
  expect(first.messages).toHaveLength(30)
  expect(finishReview(db, first, [], now, redact)).toBe(0)
  const tail = claimReview(db, id, now)!
  expect(tail.job.from_seq).toBe(first.job.to_seq)
  expect(tail.messages.map(m => m.text)).toEqual(['turn 30', 'turn 31'])
})

it('preserves the token and counters while a locked vault prevents inference', async () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  human(db, id)
  const infer = vi.fn<ModelTierChannel['infer']>()
  const runtime = deps(infer)
  const failure = vi.spyOn(runtime.vault, 'withSecrets').mockImplementation(() => { throw new Error('vault_locked') })
  await expect(drainMemoryReviews(db, runtime)).rejects.toThrow('vault_locked')
  expect(infer).not.toHaveBeenCalled()
  expect(db.prepare('SELECT status,invalid_replies FROM memory_review_jobs').get()).toEqual({ status: 'pending', invalid_replies: 0 })
  failure.mockRestore()
  infer.mockResolvedValue('{"decision":"skip"}')
  expect(await drainMemoryReviews(db, runtime)).toMatchObject({ reviewed: 1, skipped: 0 })
})

it('redacts credentials spanning the UTF-8 cutoff before sending human text and assistant summaries', async () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, now)
  const secret = 'sensitive-' + randomUUID()
  const admitted = admitPrimaryMessage(db, id, { localId: 'secret', text: 'x'.repeat(64) + secret },
    { now, deterministic: false, runEpoch: 'e', desktop: false, maxPromptBytes: windowBytes })
  expect(admitted.result).toBe('created')
  const task = claimTask(db, id, 'router', 'e', now)!
  completeTask(db, task, 'completed', now, null, { text: 'a'.repeat(1010) + secret, attachments: [] })
  human(db, id, 'x'.repeat(windowBytes - 12) + secret, now)
  const input: string[] = []
  const runtime = deps(async (tier, prompt) => {
    expect(prompt).not.toContain('sensitive-')
    input.push(prompt)
    return tier === 'hydrogen' ? '{"decision":"distill"}' : '{"operations":[]}'
  })
  await drainMemoryReviews(db, { ...runtime, credentials: [secret] }, 'consolidate')
  expect(input).toHaveLength(4)
  const data = JSON.parse(input[1]!.split('\n').at(-1)!)
  expect(Buffer.byteLength(data.messages[0].assistant)).toBeLessThanOrEqual(1024)
  expect(data.messages[0].assistant).toContain('[已隐藏]')
})

it('returns a foreground-preempted window to pending without consuming an invalid reply or advancing its watermark', async () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  human(db, id)
  const runtime = deps(async () => '{"decision":"skip"}')
  const review = await drainMemoryReviews(db, { ...runtime, channel: {
    ...runtime.channel, async inferResult() { return { outcome: 'preempted' } },
  } })
  expect(review).toMatchObject({ reviewed: 0, waiting: true })
  expect(db.prepare('SELECT status,invalid_replies,attempts FROM memory_review_jobs').get())
    .toEqual({ status: 'pending', invalid_replies: 0, attempts: 1 })
  expect(db.prepare('SELECT reviewed_through_seq FROM memory_review_watermarks WHERE session_id=?').get(id)?.reviewed_through_seq).toBe(0)
  expect(await drainMemoryReviews(db, runtime)).toMatchObject({ reviewed: 1, skipped: 0 })
})

it('excludes forgotten sources from the reclaimed review and subsequent Dream, preserving the original message', () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  const secret = randomUUID()
  const message = human(db, id, secret)
  human(db, id, 'keep')
  commitMemoryEdits(db, [add(secret)], { snapshotRevision: 1, now, redact, author: { kind: 'router', sourceMessageId: message } })
  const stale = claimReview(db, id, now)!
  forgetMemoryItem(db, 'u1', now)
  expect(finishReview(db, stale, [add(secret)], now, redact)).toBe('retry')
  const retry = claimReview(db, id, now)!
  expect(retry.messages.map(m => m.text)).toEqual(['keep'])
  expect(finishReview(db, retry, [add(secret)], now, redact)).toBe(0)
  const dream = claimDream(db, now)!
  expect(dream.groups.flatMap(g => g.messages.map(m => m.human))).toEqual(['keep'])
  expect(commitDream(db, dream, [add(secret)], now, redact)).toBe(0)
  expect(db.prepare('SELECT text FROM messages WHERE id=?').get(message)?.text).toBe(secret)
})

it('delivers the complete oversized human message before advancing the review watermark', async () => {
  using db = openDatabase(':memory:')
  const id = initializePrimary(db, 1)
  const text = '茶'.repeat(11_000) + randomUUID()
  human(db, id, text)
  const seen: string[] = []
  await drainMemoryReviews(db, deps(async (_tier, prompt) => {
    seen.push(prompt)
    return '{"decision":"skip"}'
  }))
  expect(seen).toHaveLength(1)
  expect(seen[0]).toContain(text)
  expect(pendingReviewSessions(db)).toEqual([])
})

it('backs off exponentially across manual consolidate preemptions within budget and aborts cleanly on shutdown', async () => {
  vi.useFakeTimers()
  try {
    using db = openDatabase(':memory:')
    const id = initializePrimary(db, 1)
    human(db, id, 'Always run typecheck before committing')
    let calls = 0
    const runtime = deps(async () => '{"decision":"skip"}')
    const promise = drainMemoryReviews(db, {
      ...runtime,
      consolidatePreemptWaitMs: 20_000,
      channel: {
        ...runtime.channel,
        async inferResult(tier) {
          calls++
          if (calls <= 6) return { outcome: 'preempted' }
          if (tier === 'hydrogen') return { outcome: 'ok', text: '{"decision":"distill"}' }
          return { outcome: 'ok', text: '{"operations":[{"op":"add","bucket":"user","category":"preference","content":"Run typecheck before committing"}]}' }
        },
      },
    }, 'consolidate')
    await vi.advanceTimersByTimeAsync(25_000)
    const review = await promise
    expect(calls).toBe(8)
    expect(review).toMatchObject({ reviewed: 1, skipped: 0, applied: 1, waiting: false })
    expect(readMemory(db).items.map(i => i.content)).toEqual(['Run typecheck before committing'])

    human(db, id, 'Always preempted turn')
    let exhaustedCalls = 0
    const startMs = Date.now()
    const exhaustedPromise = drainMemoryReviews(db, {
      ...runtime,
      consolidatePreemptWaitMs: 5_000,
      channel: {
        ...runtime.channel,
        async inferResult() {
          exhaustedCalls++
          return { outcome: 'preempted' }
        },
      },
    }, 'consolidate')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await exhaustedPromise).toMatchObject({ reviewed: 0, waiting: true })
    expect(exhaustedCalls).toBe(5)
    expect(Date.now() - startMs).toBeLessThanOrEqual(10_000)

    const controller = new AbortController()
    const aborted = drainMemoryReviews(db, {
      ...runtime,
      shutdown: controller.signal,
      consolidatePreemptWaitMs: 60_000,
      channel: { ...runtime.channel, async inferResult() { return { outcome: 'preempted' } } },
    }, 'consolidate')
    const expectation = expect(aborted).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(100)
    controller.abort()
    await expectation
  } finally {
    vi.useRealTimers()
  }
})

it('fast-fails immediately without preemption retries when channel is unavailable or RAM-gated', async () => {
  vi.useFakeTimers()
  try {
    using db = openDatabase(':memory:')
    const id = initializePrimary(db, 1)
    human(db, id, 'Keep test suites deterministic')
    const inferResult = vi.fn(async () => ({ outcome: 'preempted' as const }))
    const runtime = deps(async () => '{"decision":"skip"}')
    const t0 = Date.now()
    await expect(drainMemoryReviews(db, {
      ...runtime,
      consolidatePreemptWaitMs: 60_000,
      channel: { ...runtime.channel, available: () => false, inferResult },
    }, 'consolidate')).rejects.toBeInstanceOf(MemoryModelUnavailable)
    expect(inferResult).not.toHaveBeenCalled()
    expect(Date.now() - t0).toBe(0)

    const MiB = 1024 * 1024
    let free = 300 * MiB
    let executorAvailable = true
    const budget = createMemoryBudget({
      probe: () => ({ hostMemAvailable: gatewayReserveBytes + free, cgroupAvailable: Infinity }),
      routerBytes: 256 * MiB,
    })
    const stubExecutor = {
      available: () => executorAvailable,
      execute: vi.fn(async () => 'completed' as const),
      retire: async () => {},
      close: async () => {},
    } as unknown as RouterAcpExecutor
    const channel = new ModelTierChannel(stubExecutor, budget.backgroundRouterAllowed)
    const usage = { role: 'micro' as const, origin: 'memory_triage' as const }

    // RAM-gate -> failed (not preempted) with ram_gate diagnostic, so drainMemoryReviews throws immediately with zero wait.
    expect(await channel.inferResult('hydrogen', 'ram-gated', runtime.shutdown, usage, 'background')).toMatchObject({
      outcome: 'failed',
      diagnostic: { code: 'ram_gate', detail: 'memory_budget_ram_gate', tier: 'hydrogen' },
    })
    await expect(drainMemoryReviews(db, { ...runtime, consolidatePreemptWaitMs: 60_000, channel }, 'consolidate'))
      .rejects.toBeInstanceOf(MemoryModelUnavailable)
    expect(Date.now() - t0).toBe(0)

    // Executor unavailable -> failed (not preempted) with model_unavailable diagnostic.
    free = 600 * MiB
    executorAvailable = false
    expect(await channel.inferResult('hydrogen', 'offline', runtime.shutdown, usage, 'background')).toMatchObject({
      outcome: 'failed',
      diagnostic: { code: 'model_unavailable', detail: 'executor_unavailable', tier: 'hydrogen' },
    })

    // Foreground router active -> genuinely preempted with preempted diagnostic.
    executorAvailable = true
    const releaseRouter = budget.reserveRouter('coord-1', 'coord')
    expect(await channel.inferResult('hydrogen', 'busy', runtime.shutdown, usage, 'background')).toMatchObject({
      outcome: 'preempted',
      diagnostic: { code: 'preempted', detail: 'background_preempted', tier: 'hydrogen' },
    })
    releaseRouter?.()
  } finally {
    vi.useRealTimers()
  }
})

it('aligns category and bucket in resolveWindowEdits while still rejecting cross-bucket merges', () => {
  using db = openDatabase(':memory:')
  commitMemoryEdits(db, [
    { op: 'add', bucket: 'user', category: 'user_profile', content: 'Works in UTC+9 timezone' },
    { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Migrating telemetry pipeline to ClickHouse' },
  ], { snapshotRevision: 1, now, redact, author: { kind: 'router' } })
  const items = readMemory(db).items
  const resolved = resolveWindowEdits([
    { op: 'add', bucket: 'user', category: 'ongoing_fact', content: 'Maintaining open-source linter plugin' },
    { op: 'replace', bucket: 'user', targets: ['m1'], category: 'preference', content: 'Migrating telemetry pipeline to DuckDB' },
    { op: 'replace', bucket: 'user', targets: ['u1', 'm1'], content: 'cross bucket' },
  ], items)
  expect(resolved).toEqual([
    { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Maintaining open-source linter plugin' },
    { op: 'replace', bucket: 'memory', targets: ['m1'], content: 'Migrating telemetry pipeline to DuckDB' },
  ])
  const committed = commitMemoryEdits(db, resolved, { snapshotRevision: readMemory(db).revision, now: now + 1, redact, author: { kind: 'reviewer' } })
  expect(committed.applied).toBe(2)
  expect(readMemory(db).items.find(i => i.content === 'Migrating telemetry pipeline to DuckDB')?.category).toBe('ongoing_fact')
  expect(readMemory(db).items.find(i => i.content === 'Maintaining open-source linter plugin')?.bucket).toBe('memory')
})

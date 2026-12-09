import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { reserveAttachment, storeAttachment } from '../src/db/attachments.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readRouterDecision } from '../src/db/router-owner.ts'
import { initializeMemory, readMemory } from '../src/db/memory-items.ts'
import { openDatabase } from '../src/db/database.ts'
import { beginModelUsage, finishModelUsage, interruptPendingModelUsage } from '../src/db/model-usage.ts'
import { readModelUsageSummary } from '../src/db/model-usage-summary.ts'
import { beginTurnWithUserMessage } from '../src/db/turns.ts'
import { createSession } from '../src/db/sessions.ts'
import type { UsageAttempt, UsageCapture } from '../src/model-usage-types.ts'
import { checkLatestReopen } from './support/schema.ts'

function file(run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-usage-'))
  try { run(join(dir, 'gateway.sqlite')) }
  finally { rmSync(dir, { recursive: true, force: true }) }
}

it.each([0, 16, 17])('migrates v%i through v20, preserving the legacy payload across two opens', (version) => file((path) => {
  const legacy = '{ "used": 42 }'
  if (version) {
    using old = openDatabase(path, version)
    expect(old.prepare('PRAGMA user_version').get()?.user_version).toBe(version)
    expect(old.prepare("SELECT name FROM sqlite_schema WHERE name='usage_attempts'").get()).toBeUndefined()
    const { id: sessionId } = createSession(old, 'usage migration', 1)
    const { turn } = beginTurnWithUserMessage(old, { sessionId, text: 'old', localId: randomUUID(), now: 2, runEpoch: 'migration' })
    old.prepare('UPDATE turns SET usage=? WHERE id=?').run(legacy, turn!.id)
  }
  checkLatestReopen(path, (db) => {
    expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name IN ('usage_attempts','usage_calls')").all())
      .toEqual([{ strict: 1 }, { strict: 1 }])
    expect(db.prepare('SELECT id FROM usage_attempts').all()).toEqual([])
    expect(db.prepare('SELECT id FROM usage_calls').all()).toEqual([])
    if (version) expect(db.prepare('SELECT usage FROM turns').get()?.usage).toBe(legacy)
  })
}))

it('rolls back v18 on a late index collision', () => file((path) => {
  {
    using old = openDatabase(path, 17)
    old.exec('CREATE INDEX usage_call_attempt_model ON turns(id)')
  }
  expect(() => openDatabase(path)).toThrow('usage_call_attempt_model')
  using old = openDatabase(path, 17)
  expect(old.prepare("SELECT name FROM sqlite_schema WHERE name IN ('usage_attempts','usage_calls')").all()).toEqual([])
  expect(old.prepare('PRAGMA foreign_key_check').all()).toEqual([])
}))

function identity(startedAtMs: number, processId: string = randomUUID()): UsageAttempt {
  return {
    id: randomUUID(), processId, processGeneration: 1, acpSessionId: 'same-session', startedAtMs,
    providerVersion: null, negotiatedModel: 'negotiated', context: { role: 'micro', origin: 'thread_title' },
  }
}
const measured: UsageCapture = {
  outcome: 'completed', capture: 'read', expectedCalls: 1, basis: 'unknown',
  acp: { input: null, read: null, output: null, readConflict: false },
  calls: [{ rowid: 0, callKey: 'single', evidence: 'both', model: 'actual', inputTotal: 100, inputMiss: 70,
    cacheRead: 30, output: 7, pairStatus: 'known' }],
}

it('migrates a v18 database with existing decisions, usage, memory and bound attachments to empty STRICT v19 controls', () => file((path) => {
  const attachmentId = randomUUID()
  const usage = identity(5)
  const tables = ['router_checks', 'router_batches', 'router_batch_members']
  const legacy = (() => {
    using db = openDatabase(path, 18)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 18 })
    expect(db.prepare('SELECT name FROM pragma_table_list WHERE name IN (?, ?, ?)').all(...tables)).toEqual([])
    const { id } = createSession(db, 'v18', 1)
    initializeMemory(db, { memory: 'Persistent memory' }, 2)
    expect(reserveAttachment(db, {
      id: attachmentId, name: 'v18.txt', byteSize: 31, mediaType: 'text/plain', origin: 'upload',
      width: null, height: null, sha256: 'a'.repeat(64), createdAtMs: 2, url: '/api/attachments/' + attachmentId,
    }, 'v18.txt', 1_000)).toBe(true)
    storeAttachment(db, attachmentId)
    const admitted = admitPrimaryMessage(db, id, { localId: 'v18', text: 'Summarize the attached document', attachmentIds: [attachmentId] },
      { now: 3, runEpoch: 'v18', desktop: false, maxPromptBytes: 12 * 1024 ** 2, deterministic: false })
    if (admitted.result !== 'created') throw new Error('Expected v18 admission')
    beginModelUsage(db, usage)
    finishModelUsage(db, usage, measured)
    const snapshot = (db: ReturnType<typeof openDatabase>) => ({
      decision: readRouterDecision(db, admitted.turn.id),
      attempt: db.prepare('SELECT * FROM usage_attempts WHERE id=?').get(usage.id),
      calls: db.prepare(`SELECT id,attempt_id,process_id,acp_session_id,gen_rowid,acp_call_key,evidence,model,
        input_total,input_miss,cache_read,output_tokens,pair_status FROM usage_calls WHERE attempt_id=?`).all(usage.id),
      attachment: db.prepare('SELECT * FROM attachments WHERE id=?').get(attachmentId),
      queue: db.prepare('SELECT * FROM memory_distillation WHERE source_user_message_id=?').get(admitted.message.id),
      memory: readMemory(db),
    })
    expect(snapshot(db)).toMatchObject({
      decision: { phase: 'pending' }, attempt: { id: usage.id }, calls: [{ attempt_id: usage.id }],
      attachment: { message_id: admitted.message.id, turn_id: admitted.turn.id }, queue: { processed: 0 },
    })
    return { snapshot, data: snapshot(db) }
  })()
  checkLatestReopen(path, (db) => {
    const migrated = legacy.snapshot(db)
    expect(migrated).toMatchObject({ ...legacy.data, attachment: { ...legacy.data.attachment, report_scope: null } })
    expect(migrated.memory.items[0]).toMatchObject({ bucket: 'memory', handle: 'm1', authorKind: 'migration' })
    expect(db.prepare('SELECT strict FROM pragma_table_list WHERE name IN (?, ?, ?)').all(...tables)).toEqual([{ strict: 1 }, { strict: 1 }, { strict: 1 }])
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='router_checks_work'").get()?.sql).toContain("WHERE state<>'done'")
    expect(db.prepare('SELECT COUNT(*) AS total FROM router_checks UNION ALL SELECT COUNT(*) FROM router_batches UNION ALL SELECT COUNT(*) FROM router_batch_members').all())
      .toEqual([{ total: 0 }, { total: 0 }, { total: 0 }])
  })
}))

it('upgrades ACP evidence in place, ignores duplicate delivery, and preserves physical ownership', () => {
  using db = openDatabase(':memory:')
  const a = identity(1)
  const b = identity(2, a.processId)
  const c = identity(3)
  for (const attempt of [a, b, c]) beginModelUsage(db, attempt)
  const fallback: UsageCapture = { ...measured, capture: 'missing', calls: [{ ...measured.calls[0]!, rowid: null, evidence: 'acp' }] }
  finishModelUsage(db, a, fallback)
  const first = db.prepare('SELECT id FROM usage_calls').get()
  finishModelUsage(db, a, measured)
  finishModelUsage(db, a, measured)
  finishModelUsage(db, a, fallback)
  expect(db.prepare('SELECT id,gen_rowid,evidence FROM usage_calls').all()).toEqual([{ ...first, gen_rowid: 0, evidence: 'both' }])
  expect(finishModelUsage(db, b, measured)).toBe(true)
  finishModelUsage(db, c, measured)
  expect(db.prepare('SELECT attempt_id FROM usage_calls ORDER BY id').all()).toEqual([{ attempt_id: a.id }, { attempt_id: c.id }])
  expect(() => db.prepare('UPDATE usage_calls SET acp_session_id=? WHERE attempt_id=?').run('other', a.id)).toThrow(/FOREIGN KEY/u)
  expect(db.prepare('SELECT capture,expected_calls FROM usage_attempts WHERE id=?').get(b.id)).toEqual({ capture: 'ambiguous', expected_calls: null })
})

it('keeps attempt coverage independent of per-model filtering and recovers pending rows', () => {
  using db = openDatabase(':memory:')
  const a = identity(1)
  const b = identity(2)
  beginModelUsage(db, a)
  beginModelUsage(db, b)
  finishModelUsage(db, a, measured)
  const query = { fromMs: 1, toMs: 3, model: 'actual', groupBy: 'role,model' as const }
  expect(readModelUsageSummary(db, query)).toMatchObject({
    scope: { attempts: 2, knownCountAttempts: 1, pendingAttempts: 1, expectedCalls: null, overallPairCoverage: null },
    groups: [{ observedCalls: 1, measuredCalls: 1, pairCoverage: 1, cacheHitRate: 0.3, cacheHitRateLowerBound: 0.3 }],
  })
  interruptPendingModelUsage(db)
  expect(db.prepare('SELECT outcome,capture FROM usage_attempts WHERE id=?').get(b.id))
    .toEqual({ outcome: 'interrupted_unknown', capture: 'unavailable' })
  expect(readModelUsageSummary(db, { ...query, fromMs: 3, toMs: 4 }))
    .toMatchObject({ scope: { attempts: 0, expectedCalls: 0, overallPairCoverage: null }, groups: [] })
})

it('computes cacheHitRateLowerBound across unmeasured known-input, null-input, zero-read and all-unmeasured calls', () => {
  using db = openDatabase(':memory:')
  const record = (startedAtMs: number, calls: UsageCapture['calls']) => {
    const attempt = identity(startedAtMs)
    beginModelUsage(db, attempt)
    finishModelUsage(db, attempt, { ...measured, calls })
  }

  // Known + unmeasured with input_miss only -> lower bound assumes 0 cache read on unmeasured call.
  record(1, [
    { rowid: 0, callKey: null, evidence: 'gen', model: 'm-miss', inputTotal: 100, inputMiss: 40, cacheRead: 60, output: 5, pairStatus: 'known' },
    { rowid: 1, callKey: null, evidence: 'gen', model: 'm-miss', inputTotal: null, inputMiss: 100, cacheRead: null, output: 5, pairStatus: 'unknown' },
  ])
  // Known + conflict with input_total -> uses input_total in denominator.
  record(2, [
    { rowid: 0, callKey: null, evidence: 'gen', model: 'm-conflict', inputTotal: 100, inputMiss: 40, cacheRead: 60, output: 5, pairStatus: 'known' },
    { rowid: 1, callKey: null, evidence: 'gen', model: 'm-conflict', inputTotal: 200, inputMiss: 200, cacheRead: 0, output: 5, pairStatus: 'conflict' },
  ])
  // Known + unmeasured with NULL input_total and input_miss -> no finite denominator.
  record(3, [
    { rowid: 0, callKey: null, evidence: 'gen', model: 'm-null', inputTotal: 100, inputMiss: 40, cacheRead: 60, output: 5, pairStatus: 'known' },
    { rowid: 1, callKey: null, evidence: 'gen', model: 'm-null', inputTotal: null, inputMiss: null, cacheRead: null, output: null, pairStatus: 'unknown' },
  ])
  // Mixed: known-input unmeasured + null-input unmeasured -> unknown denominator.
  record(4, [
    { rowid: 0, callKey: null, evidence: 'gen', model: 'm-mixed', inputTotal: 100, inputMiss: 40, cacheRead: 60, output: 5, pairStatus: 'known' },
    { rowid: 1, callKey: null, evidence: 'gen', model: 'm-mixed', inputTotal: null, inputMiss: 100, cacheRead: null, output: 5, pairStatus: 'unknown' },
    { rowid: 2, callKey: null, evidence: 'gen', model: 'm-mixed', inputTotal: null, inputMiss: null, cacheRead: null, output: null, pairStatus: 'unknown' },
  ])
  // Unknown denominator even with zero measured cache read.
  record(5, [
    { rowid: 0, callKey: null, evidence: 'gen', model: 'm-zero', inputTotal: 100, inputMiss: 100, cacheRead: 0, output: 5, pairStatus: 'known' },
    { rowid: 1, callKey: null, evidence: 'gen', model: 'm-zero', inputTotal: null, inputMiss: null, cacheRead: null, output: null, pairStatus: 'unknown' },
  ])
  // Only unmeasured calls with known input -> lower bound is zero.
  record(6, [
    { rowid: 0, callKey: null, evidence: 'gen', model: 'm-unmeasured', inputTotal: null, inputMiss: 50, cacheRead: null, output: 5, pairStatus: 'unknown' },
  ])

  const summary = readModelUsageSummary(db, { fromMs: 1, toMs: 10, groupBy: 'model' })
  const byModel = new Map(summary.groups.map((group) => [group.model, group]))

  expect(byModel.get('m-miss')).toMatchObject({ pairCoverage: 0.5, cacheHitRate: 0.6, cacheHitRateLowerBound: 0.3 })
  expect(byModel.get('m-conflict')).toMatchObject({ pairCoverage: 0.5, cacheHitRate: 0.6, cacheHitRateLowerBound: 0.2 })
  expect(byModel.get('m-null')).toMatchObject({ pairCoverage: 0.5, cacheHitRate: 0.6, cacheHitRateLowerBound: null })
  expect(byModel.get('m-mixed')).toMatchObject({ pairCoverage: 1 / 3, cacheHitRate: 0.6, cacheHitRateLowerBound: null })
  expect(byModel.get('m-zero')).toMatchObject({ pairCoverage: 0.5, cacheHitRate: 0, cacheHitRateLowerBound: null })
  expect(byModel.get('m-unmeasured')).toMatchObject({ pairCoverage: 0, cacheHitRate: null, cacheHitRateLowerBound: 0 })

  for (const group of summary.groups) {
    if (group.cacheHitRate !== null && group.cacheHitRateLowerBound !== null) {
      expect(group.cacheHitRateLowerBound).toBeLessThanOrEqual(group.cacheHitRate)
    }
  }
})

it.each([false, true])('reconciles proved single-call evidence in either arrival order (ACP first=%s)', (acpFirst) => {
  using db = openDatabase(':memory:')
  const attempt = identity(1)
  beginModelUsage(db, attempt)
  const fallback: UsageCapture = {
    ...measured, capture: 'missing', basis: 'inclusive', acp: { ...measured.acp, input: 100, read: 30 },
    calls: [{ ...measured.calls[0]!, rowid: null, evidence: 'acp', model: null }],
  }
  const physical: UsageCapture = {
    ...measured, calls: [{ ...measured.calls[0]!, callKey: null, evidence: 'gen', inputTotal: null, cacheRead: null, pairStatus: 'unknown' }],
  }
  const arrival = acpFirst ? [fallback, physical] : [physical, fallback]
  for (const result of [...arrival, ...arrival]) finishModelUsage(db, attempt, result)
  expect(db.prepare('SELECT id,gen_rowid,acp_call_key,evidence,model,input_total,cache_read,pair_status FROM usage_calls').all()).toEqual([
    { id: 1, gen_rowid: 0, acp_call_key: 'single', evidence: 'both', model: 'actual', input_total: 100, cache_read: 30, pair_status: 'known' },
  ])
  expect(db.prepare('SELECT capture,input_basis,acp_input,acp_read FROM usage_attempts').get())
    .toEqual({ capture: 'read', input_basis: 'inclusive', acp_input: 100, acp_read: 30 })
})

import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { agyInputBasis, projectTokenCounts, reconcileUsage } from '../src/acp/usage-reconciliation.ts'
import { generationStorage } from '../src/db/agy-usage-counts.ts'
import { openDatabase } from '../src/db/database.ts'

function varint(value: number | bigint) {
  let n = BigInt.asUintN(64, BigInt(value))
  const bytes: number[] = []
  while (n >= 128n) {
    bytes.push(Number(n & 127n) + 128)
    n >>= 7n
  }
  return Buffer.from([...bytes, Number(n)])
}

function field(tag: number, value: number | bigint | string | Buffer) {
  if (typeof value === 'number' || typeof value === 'bigint') return Buffer.concat([varint(tag * 8), varint(value)])
  const bytes = Buffer.from(value)
  return Buffer.concat([varint(tag * 8 + 2), varint(bytes.length), bytes])
}

it('reads WAL rows with rowid zero, projects only counts and reconciles the captured V5 replay', () => {
  const home = mkdtempSync(join(tmpdir(), 'hachimi-counts-'))
  try {
    const session = randomUUID()
    const dir = join(home, '.gemini/antigravity-cli/conversations')
    mkdirSync(dir, { recursive: true })
    const counter = generationStorage(home)!(session)
    const baseline = counter.baseline(true)
    using db = openDatabase(join(dir, session + '.db'))
    db.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
    const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
    const confidential = 'private-' + randomUUID()
    function generation(rowid: number, usage: Buffer, model = 'gemini-4-hydrogen') {
      insert.run(rowid, field(1, Buffer.concat([field(1, confidential), field(4, usage), field(19, model)])))
    }
    // Agy 1.5.20 V5.pinned.json, first protocol round.
    generation(0, Buffer.concat([field(2, 11551), field(3, 147)]))
    generation(1, Buffer.concat([field(2, 2288), field(3, 193), field(5, 9502)]))
    const usage = { inputTokens: 13839, cachedReadTokens: 9502, outputTokens: 340, totalTokens: 23681 }
    const window = counter.window(baseline)
    expect(JSON.stringify(window)).not.toContain(confidential)
    expect(window.rows.map(({ rowid }) => rowid)).toEqual([0, 1])
    const result = reconcileUsage({
      window, notifications: projectTokenCounts({ size: 30000, used: 22000 }), final: projectTokenCounts(usage),
      basis: agyInputBasis('1.5.20', usage), drained: true, outcome: 'completed',
    })
    expect(result.expectedCalls).toBe(2)
    expect(result.calls.every(({ pairStatus }) => pairStatus === 'known')).toBe(true)
    const input = result.calls.reduce((total, call) => total + call.inputTotal!, 0)
    const read = result.calls.reduce((total, call) => total + call.cacheRead!, 0)
    expect({ input, read, percent: (100 * read / input).toFixed(4) }).toEqual({ input: 23341, read: 9502, percent: '40.7095' })

    const next = counter.baseline(false)
    // Agy compacts non-count prompt blobs on previous rows when appending a new turn.
    db.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 1')
      .run(field(1, Buffer.concat([field(4, Buffer.concat([field(2, 2288), field(3, 193), field(5, 9502)])), field(19, 'gemini-4-hydrogen')])))
    generation(2, Buffer.concat([field(2, -1), field(3, 2n ** 53n), field(5, 0)]), '/private/' + confidential)
    insert.run(3, Buffer.from([0xff]))
    expect(counter.window(next)).toEqual({ capture: 'partial', rows: [
      { rowid: 2, model: null, inputMiss: null, cacheRead: 0, output: null, bad: false },
      { rowid: 3, model: null, inputMiss: null, cacheRead: null, output: null, bad: true },
    ] })
    db.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 1')
      .run(field(1, Buffer.concat([field(4, Buffer.concat([field(2, 9999), field(3, 193), field(5, 9502)])), field(19, 'gemini-4-hydrogen')])))
    expect(counter.window(next)).toEqual({ capture: 'ambiguous', rows: [] })
    db.exec('DELETE FROM gen_metadata')
    expect(counter.window(next)).toEqual({ capture: 'ambiguous', rows: [] })
  } finally { rmSync(home, { recursive: true, force: true }) }
})

it('keeps inclusive usage at 30%, leaves unknown ACP-only baselines unallocated, and surfaces conflicts', () => {
  const notifications = projectTokenCounts({ inputTokens: 99, size: 200, used: 100 })
  const final = projectTokenCounts({ inputTokens: 100, cachedInputTokens: 30 })
  const input = {
    window: { capture: 'missing' as const, rows: [] }, notifications, final,
    basis: 'inclusive' as const, drained: true, outcome: 'completed' as const,
  }
  expect(reconcileUsage(input)).toMatchObject({ expectedCalls: null, calls: [] })
  expect(reconcileUsage({ ...input, singleCallKey: 'single' })).toMatchObject({
    expectedCalls: 1, calls: [{ inputTotal: 100, inputMiss: 70, cacheRead: 30, pairStatus: 'known' }],
  })
  expect(reconcileUsage({ ...input, singleCallKey: 'single',
    final: projectTokenCounts({ inputTokens: 100, cachedReadTokens: 30, cachedInputTokens: 31 }),
  }).calls[0]?.pairStatus).toBe('conflict')
  expect(agyInputBasis('1.5.20', { inputTokens: 100, cachedReadTokens: 30 })).toBe('miss_only')
  expect(agyInputBasis('1.5.21', { inputTokens: 100, cachedReadTokens: 30 })).toBe('miss_only')
  expect(agyInputBasis('1.5.22', { inputTokens: 100, cachedReadTokens: 30 })).toBe('unknown')
  expect(agyInputBasis('1.5.19', { inputTokens: 100, cachedReadTokens: 30 })).toBe('unknown')
  expect(agyInputBasis('1.6.0', { inputTokens: 100, cachedReadTokens: 30 })).toBe('unknown')
  expect(agyInputBasis('1.5.21', { inputTokens: 100, cachedReadTokens: 30, cachedInputTokens: 30 })).toBe('unknown')
})

it('reconciles unverified 1.5.22 physical rows when miss_only matches final, while keeping mismatched or ACP-only unknown', () => {
  const usage = { inputTokens: 13839, cachedReadTokens: 9502, outputTokens: 340 }
  const basis = agyInputBasis('1.5.22', usage)
  expect(basis).toBe('unknown')
  const matched = reconcileUsage({
    window: { capture: 'read', rows: [
      { rowid: 0, model: 'gemini-4-hydrogen', inputMiss: 11551, output: 147, cacheRead: null, bad: false },
      { rowid: 1, model: 'gemini-4-hydrogen', inputMiss: 2288, output: 193, cacheRead: 9502, bad: false },
    ] },
    notifications: projectTokenCounts(null), final: projectTokenCounts(usage),
    basis, drained: true, outcome: 'completed',
  })
  expect(matched.expectedCalls).toBe(2)
  expect(matched.calls).toEqual([
    { rowid: 0, callKey: null, evidence: 'both', model: 'gemini-4-hydrogen', inputMiss: 11551, cacheRead: 0, output: 147, inputTotal: 11551, pairStatus: 'known' },
    { rowid: 1, callKey: null, evidence: 'gen', model: 'gemini-4-hydrogen', inputMiss: 2288, cacheRead: 9502, output: 193, inputTotal: 11790, pairStatus: 'known' },
  ])

  const mismatched = reconcileUsage({
    window: { capture: 'read', rows: [
      { rowid: 0, model: 'gemini-4-hydrogen', inputMiss: 100, output: 10, cacheRead: null, bad: false },
      { rowid: 1, model: 'gemini-4-hydrogen', inputMiss: 200, output: 20, cacheRead: 50, bad: false },
    ] },
    notifications: projectTokenCounts(null),
    final: projectTokenCounts({ inputTokens: 350, cachedReadTokens: 50, outputTokens: 30 }),
    basis, drained: true, outcome: 'completed',
  })
  expect(mismatched.calls).toMatchObject([
    { pairStatus: 'unknown', cacheRead: null, inputTotal: null },
    { pairStatus: 'known', cacheRead: 50, inputTotal: 250 },
  ])

  const acpOnly = reconcileUsage({
    window: { capture: 'missing', rows: [] },
    notifications: projectTokenCounts(null), final: projectTokenCounts(usage),
    basis, drained: true, outcome: 'completed', singleCallKey: 'single',
  })
  expect(acpOnly.calls).toMatchObject([
    { evidence: 'acp', inputMiss: null, inputTotal: null, cacheRead: 9502, pairStatus: 'unknown' },
  ])
})

it('does not infer a zero-call window from missing rows when ACP reported tokens', () => {
  expect(reconcileUsage({
    window: { capture: 'read', rows: [] }, notifications: projectTokenCounts({ size: 30000 }),
    final: projectTokenCounts({ inputTokens: 40, cachedReadTokens: 0 }), basis: 'unknown', drained: true, outcome: 'completed',
  })).toMatchObject({ expectedCalls: null, capture: 'partial', calls: [] })
})

it('keeps a positive cache residual unknown when two physical rows omit cache read', () => {
  const final = projectTokenCounts({ inputTokens: 20, outputTokens: 5, cachedReadTokens: 7 })
  expect(reconcileUsage({
    window: { capture: 'read', rows: [
      { rowid: 0, model: null, inputMiss: 10, output: 2, cacheRead: null, bad: false },
      { rowid: 1, model: null, inputMiss: 10, output: 3, cacheRead: null, bad: false },
    ] },
    notifications: projectTokenCounts(null), final, basis: 'miss_only', drained: true, outcome: 'completed',
  })).toMatchObject({ expectedCalls: 2, calls: [{ pairStatus: 'unknown', cacheRead: null }, { pairStatus: 'unknown', cacheRead: null }] })
})

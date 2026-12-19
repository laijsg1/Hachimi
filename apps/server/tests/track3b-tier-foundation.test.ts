import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import {
  activeMemoryItems,
  memoryAt,
  memoryRevision,
  readMemory,
  readTieredMemory,
  recordHumanMemoryMessage,
  workerMemoryAt,
} from '../src/db/memory-items.ts'
import {
  archivalMemoryMaxBytes,
  archivalMemoryMaxItems,
  checkPostTxTierBudgets,
  clearMemoryPressureReliefNeeded,
  collectCleanInheritedParentSources,
  coreMemoryPressure,
  isMemoryPressureReliefNeeded,
  isTierOnlyTransition,
  markMemoryPressureReliefNeeded,
  normalizeMemoryTier,
  preserveBudgetBlockedAddsInTx,
  resolveEditTier,
} from '../src/db/memory-tier-helpers.ts'
import { recallArchivalMemories } from '../src/db/memory-archival-recall.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import {
  hasMemoryTiers,
  memoryTiersSchema,
  memoryTiersSchemaAvailable,
  memoryTiersVersion,
} from '../src/db/migration-memory-tiers.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { patrolLifecycleVersion } from '../src/db/migration-patrol-lifecycle.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import {
  archivalMemoryLimits,
  memoryBudgets,
  memoryLineBytes,
  memoryLimits,
  memorySnapshot,
  tieredMemoryBudgets,
  tieredMemorySnapshot,
} from '../src/memory-format.ts'
import { expectLatestSchema, removeMemoryItemsSchema } from './support/schema.ts'

const now = Date.parse('2026-12-18T12:00:00Z')
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function insertArchivalRow(
  db: ReturnType<typeof openDatabase>,
  params: {
    id?: string
    handle?: string | null
    category?: 'ongoing_fact' | 'preference' | 'user_profile' | 'response_style'
    factKey: string
    content: string
    tier?: 'core' | 'archival'
    status?: 'active' | 'superseded' | 'forgotten'
    createdRevision?: number
    retiredRevision?: number | null
    supersededById?: string | null
    updatedAtMs?: number
  },
) {
  const id = params.id ?? randomUUID()
  const category = params.category ?? 'ongoing_fact'
  const tier = params.tier ?? 'archival'
  const status = params.status ?? 'active'
  const createdRev = params.createdRevision ?? 1
  const retiredRev = params.retiredRevision ?? null
  const supersededById = params.supersededById ?? null
  const updatedAtMs = params.updatedAtMs ?? now
  const handle = params.handle === undefined ? `m_${id.slice(0, 8)}` : params.handle
  db.prepare(`
    INSERT INTO memory_items (
      id, handle, category, fact_key, content, status, tier,
      created_revision, retired_revision, superseded_by_id, created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, handle, category, params.factKey, params.content, status, tier, createdRev, retiredRev, supersededById, updatedAtMs, updatedAtMs)
  return id
}

describe('Track 3b Wave 1.0 schema v48, tier helpers, and archival recall', () => {
  it('throws defensively when memory_items is missing without advancing user_version, upgrades v47 -> v48 idempotently, and enforces tier CHECK', () => {
    using missingDb = openDatabase(':memory:')
    removeMemoryItemsSchema(missingDb)
    missingDb.exec('PRAGMA user_version = 47;')
    expect(() => memoryTiersSchema(missingDb)).toThrow('memory_tiers_migration_missing_memory_items')
    expect(missingDb.prepare('PRAGMA user_version').get()).toEqual({ user_version: 47 })
    expect(memoryTiersSchemaAvailable(missingDb)).toBe(false)

    const dir = tempDir('hch-v48-mig-')
    const dbPath = join(dir, 'hachimi.sqlite')
    {
      using v47 = openDatabase(dbPath, patrolLifecycleVersion)
      expect(v47.prepare('PRAGMA user_version').get()).toEqual({ user_version: 47 })
      expect(memoryTiersSchemaAvailable(v47)).toBe(false)
      expect(hasMemoryTiers(v47)).toBe(false)

      commitMemoryEdits(v47, [
        { op: 'add', bucket: 'user', category: 'response_style', factKey: 'style_1', content: 'Be concise' },
        { op: 'add', bucket: 'user', category: 'user_profile', factKey: 'profile_1', content: 'Lives in Kyoto' },
        { op: 'add', bucket: 'user', category: 'preference', factKey: 'pref_1', content: 'Uses Neovim' },
        { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'fact_1', content: 'Migrating metrics to DuckDB' },
      ], { snapshotRevision: memoryRevision(v47), now, redact: (s) => s, author: { kind: 'reviewer' } })
    }

    {
      using db = openDatabase(dbPath)
      expect(latestVersion).toBeGreaterThanOrEqual(memoryTiersVersion)
      expect(memoryTiersVersion).toBe(48)
      expectLatestSchema(db)
      expect(memoryTiersSchemaAvailable(db)).toBe(true)
      expect(hasMemoryTiers(db)).toBe(true)

      // Zero migration-time reclassification: all existing rows stay 'core'
      const tiers = db.prepare('SELECT category, tier FROM memory_items ORDER BY category').all()
      expect(tiers).toEqual([
        { category: 'ongoing_fact', tier: 'core' },
        { category: 'preference', tier: 'core' },
        { category: 'response_style', tier: 'core' },
        { category: 'user_profile', tier: 'core' },
      ])

      const idx = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'memory_items_tier_active'").get() as { sql: string } | undefined
      expect(idx?.sql).toContain('memory_items(tier, bucket, updated_at_ms DESC)')
      expect(idx?.sql).toContain("WHERE status = 'active'")

      // CHECK rejects 'archival' for non-ongoing_fact categories
      for (const badCat of ['preference', 'user_profile', 'response_style'] as const) {
        expect(() => {
          db.prepare(`
            INSERT INTO memory_items (id, category, fact_key, content, status, tier, created_revision, created_at_ms, updated_at_ms)
            VALUES (?, ?, ?, 'Invalid tier', 'active', 'archival', 1, ?, ?)
          `).run(randomUUID(), badCat, `bad_${badCat}`, now, now)
        }).toThrow()
      }

      // CHECK allows 'archival' for ongoing_fact and rejects unknown tier values
      const okId = insertArchivalRow(db, { factKey: 'arch_ok', content: 'Archived ongoing fact', tier: 'archival' })
      expect(db.prepare('SELECT tier FROM memory_items WHERE id = ?').get(okId)).toEqual({ tier: 'archival' })
      expect(() => {
        db.prepare(`
          INSERT INTO memory_items (id, category, fact_key, content, status, tier, created_revision, created_at_ms, updated_at_ms)
          VALUES (?, 'ongoing_fact', 'bad_tier_val', 'Bad', 'active', 'cold', 1, ?, ?)
        `).run(randomUUID(), now, now)
      }).toThrow()

      // Idempotent re-run at v48 target, then verify latest schema
      memoryTiersSchema(db)
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: memoryTiersVersion })
    }

    using reopened = openDatabase(dbPath)
    expectLatestSchema(reopened)
    expect(reopened.prepare('SELECT count(*) AS n FROM memory_items').get()?.n).toBe(5)
  })

  it('computes independent per-tier budgets, formatting, pressure threshold, and 1-to-1 tier-only transitions', () => {
    expect(archivalMemoryLimits).toEqual({ maxBytes: 16 * 1024, maxItems: 64 })
    expect(archivalMemoryMaxBytes).toBe(16 * 1024)
    expect(archivalMemoryMaxItems).toBe(64)

    expect(normalizeMemoryTier('archival', 'ongoing_fact')).toBe('archival')
    expect(normalizeMemoryTier('archival', 'preference')).toBe('core')
    expect(normalizeMemoryTier('archival', 'user_profile')).toBe('core')
    expect(normalizeMemoryTier('archival', 'response_style')).toBe('core')
    expect(normalizeMemoryTier('other', 'ongoing_fact')).toBe('core')
    expect(normalizeMemoryTier(undefined, 'ongoing_fact')).toBe('core')

    expect(isTierOnlyTransition(
      { category: 'ongoing_fact', bucket: 'memory', content: '  Tracks  DuckDB\u3000pipeline ', tier: 'core' },
      { category: 'ongoing_fact', bucket: 'memory', content: 'Tracks  DuckDB\u3000pipeline', tier: 'archival' },
    )).toBe(true)
    expect(isTierOnlyTransition(
      { category: 'ongoing_fact', bucket: 'memory', content: 'Tracks DuckDB', tier: 'archival' },
      { category: 'ongoing_fact', bucket: 'memory', content: 'Tracks DuckDB', tier: 'core' },
    )).toBe(true)
    expect(isTierOnlyTransition(
      { category: 'ongoing_fact', bucket: 'memory', content: 'Tracks DuckDB', tier: 'core' },
      { category: 'ongoing_fact', bucket: 'memory', content: 'Tracks DuckDB', tier: 'core' },
    )).toBe(false)
    expect(isTierOnlyTransition(
      { category: 'ongoing_fact', bucket: 'memory', content: 'Tracks DuckDB', tier: 'core' },
      { category: 'ongoing_fact', bucket: 'memory', content: 'Tracks SQLite', tier: 'archival' },
    )).toBe(false)
    expect(isTierOnlyTransition(
      { category: 'preference', bucket: 'user', content: 'Uses Rust', tier: 'core' },
      { category: 'ongoing_fact', bucket: 'memory', content: 'Uses Rust', tier: 'archival' },
    )).toBe(false)

    const userFact = { category: 'preference' as const, factKey: 'u1', handle: 'u1', content: 'Prefers dark mode', tier: 'core' as const }
    const coreFact = { category: 'ongoing_fact' as const, factKey: 'm1', handle: 'm1', content: 'Core fact', tier: 'core' as const }
    const archFact = { category: 'ongoing_fact' as const, factKey: 'm2', handle: 'm2', content: 'Archived fact', tier: 'archival' as const }

    // Core-only memoryBudgets and memorySnapshot ignore archival items
    const coreOnlyBudgets = memoryBudgets([userFact, coreFact])
    expect(memoryBudgets([userFact, coreFact, archFact])).toEqual(coreOnlyBudgets)
    expect(memorySnapshot([userFact, coreFact, archFact])).toBe(memorySnapshot([userFact, coreFact]))
    expect(memorySnapshot([userFact, coreFact, archFact])).not.toContain('Archived fact')

    // tieredMemorySnapshot matches memorySnapshot byte-for-byte when 0 archival items and !showEmptyArchival
    expect(tieredMemorySnapshot([userFact, coreFact])).toBe(memorySnapshot([userFact, coreFact]))
    expect(tieredMemorySnapshot([userFact, coreFact], undefined, { showEmptyArchival: true }))
      .toContain('[archival 0/16384B (0/64 items)]')
    expect(tieredMemorySnapshot([userFact, coreFact, archFact]))
      .toContain('- [m2] Archived fact')

    const tiered = tieredMemoryBudgets([userFact, coreFact, archFact])
    expect(tiered.user.limitBytes).toBe(memoryLimits.user)
    expect(tiered.memory.limitBytes).toBe(memoryLimits.memory)
    expect(tiered.archival).toEqual({
      usedBytes: memoryLineBytes(archFact),
      limitBytes: 16 * 1024,
      usedItems: 1,
      limitItems: 64,
    })

    // coreMemoryPressure checks >= 85% Core memory (7168 * 0.85 = 6092.8 => >= 6093 B) and ignores archival
    const nearThreshold = { category: 'ongoing_fact' as const, factKey: 'm_big', handle: 'm3', content: 'a'.repeat(6092 - Buffer.byteLength('- [m3] \n')), tier: 'core' as const }
    const hugeArch = { category: 'ongoing_fact' as const, factKey: 'm_arch', handle: 'm4', content: 'b'.repeat(400), tier: 'archival' as const }
    expect(coreMemoryPressure([nearThreshold, hugeArch]).pressured).toBe(false)
    const atThreshold = { ...nearThreshold, content: nearThreshold.content + 'x' }
    expect(coreMemoryPressure([atThreshold, hugeArch]).pressured).toBe(true)

    // resolveEditTier enforces Decision 5B + Opus P2-1
    expect(resolveEditTier({ op: 'add', bucket: 'user', requestedTier: 'archival', parentTiers: [], authorKind: 'dream', allowArchivalDemotion: true }))
      .toEqual({ ok: false, reason: 'archival_not_allowed_for_user_bucket' })
    expect(resolveEditTier({ op: 'add', bucket: 'memory', requestedTier: 'archival', parentTiers: [], authorKind: 'dream', allowArchivalDemotion: true }))
      .toEqual({ ok: false, reason: 'archival_not_allowed_on_add' })
    expect(resolveEditTier({ op: 'replace', bucket: 'memory', requestedTier: 'archival', parentTiers: ['core'], authorKind: 'reviewer', allowArchivalDemotion: true }))
      .toEqual({ ok: false, reason: 'archival_demotion_not_allowed' })
    expect(resolveEditTier({ op: 'replace', bucket: 'memory', requestedTier: 'archival', parentTiers: ['core'], authorKind: 'dream', allowArchivalDemotion: false }))
      .toEqual({ ok: false, reason: 'archival_demotion_not_allowed' })
    expect(resolveEditTier({ op: 'replace', bucket: 'memory', requestedTier: 'archival', parentTiers: ['core'], authorKind: 'dream', allowArchivalDemotion: true }))
      .toEqual({ ok: true, tier: 'archival' })
    expect(resolveEditTier({ op: 'replace', bucket: 'memory', parentTiers: ['archival'], authorKind: 'router' }))
      .toEqual({ ok: true, tier: 'archival' })
    expect(resolveEditTier({ op: 'replace', bucket: 'memory', requestedTier: 'core', parentTiers: ['archival'], authorKind: 'reviewer' }))
      .toEqual({ ok: true, tier: 'core' })

    // Independent post-tx tier budgets
    const fullUser = Array.from({ length: 8 }, (_, i) => ({
      category: 'preference' as const, factKey: `u${i}`, handle: `u${i}`, content: 'x'.repeat(435), tier: 'core' as const,
    }))
    const fullCoreMem = Array.from({ length: 16 }, (_, i) => ({
      category: 'ongoing_fact' as const, factKey: `m${i}`, handle: `m${i}`, content: 'y'.repeat(435), tier: 'core' as const,
    }))
    const currentRows = [...fullUser, ...fullCoreMem]
    // Core user full -> blocks core user add, does NOT block archival demotion of core memory item
    expect(checkPostTxTierBudgets({
      currentRows,
      remaining: currentRows,
      candidate: { category: 'preference', factKey: 'u_over', handle: 'u99', content: 'x'.repeat(200), tier: 'core' },
      bucket: 'user',
      resolvedTier: 'core',
    })).toMatchObject({ ok: false, reason: 'core_budget_exceeded' })

    const demotedTarget = fullCoreMem[0]!
    expect(checkPostTxTierBudgets({
      currentRows,
      remaining: currentRows.filter((r) => r !== demotedTarget),
      candidate: { ...demotedTarget, handle: 'm99', tier: 'archival' },
      bucket: 'memory',
      resolvedTier: 'archival',
    })).toMatchObject({ ok: true })

    // Archival item count cap (<= 64 items) enforced independently even when bytes < 16 KiB
    const archival64 = Array.from({ length: 64 }, (_, i) => ({
      category: 'ongoing_fact' as const, factKey: `a${i}`, handle: `m${100 + i}`, content: `small-${i}`, tier: 'archival' as const,
    }))
    expect(checkPostTxTierBudgets({
      currentRows: archival64,
      remaining: archival64,
      candidate: { category: 'ongoing_fact', factKey: 'a64', handle: 'm200', content: 'small-64', tier: 'archival' },
      bucket: 'memory',
      resolvedTier: 'archival',
    })).toMatchObject({ ok: false, reason: 'archival_items_exceeded' })

    // Archival bytes cap (<= 16 KiB) enforced independently even when items < 64
    const archivalBytesFull = Array.from({ length: 34 }, (_, i) => ({
      category: 'ongoing_fact' as const, factKey: `ab${i}`, handle: `m${300 + i}`, content: 'z'.repeat(470), tier: 'archival' as const,
    }))
    expect(checkPostTxTierBudgets({
      currentRows: archivalBytesFull,
      remaining: archivalBytesFull,
      candidate: { category: 'ongoing_fact', factKey: 'ab_over', handle: 'm400', content: 'z'.repeat(400), tier: 'archival' },
      bucket: 'memory',
      resolvedTier: 'archival',
    })).toMatchObject({ ok: false, reason: 'archival_bytes_exceeded' })
  })

  it('filters memoryAt/workerMemoryAt to Core by default while keeping readMemory V2-strict and supporting explicit tier options', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 10_000)
    const msgClean = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Working on Kyoto trip and DuckDB', turnId: null, localId: null, attachments: [], createdAtMs: now - 5000,
    })
    const msgForgotten = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Secret hotel reservation', turnId: null, localId: null, attachments: [], createdAtMs: now - 4000,
    })
    recordHumanMemoryMessage(db, msgClean.id)
    recordHumanMemoryMessage(db, msgForgotten.id)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'core_fact', content: 'Core project active', sourceMessageIds: [msgClean.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'arch_fact', content: 'Archived historical note', sourceMessageIds: [msgClean.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'forgot_fact', content: 'Hotel code 9912', sourceMessageIds: [msgForgotten.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 3000, redact: (s) => s, author: { kind: 'reviewer' } })

    const archItem = readMemory(db).items.find((i) => i.factKey === 'arch_fact')!
    const forgotItem = readMemory(db).items.find((i) => i.factKey === 'forgot_fact')!
    db.prepare("UPDATE memory_items SET tier = 'archival' WHERE id = ?").run(archItem.id)
    forgetMemoryItem(db, forgotItem.id, now - 2000)

    // Default memoryAt / workerMemoryAt exclude archival items (resident Core-only!)
    const rev = memoryRevision(db)
    expect(memoryAt(db, rev - 1).map((f) => [f.factKey, f.content])).toEqual([
      ['core_fact', 'Core project active'],
      ['forgot_fact', '[forgotten]'],
    ])
    expect(memoryAt(db, rev).map((f) => f.factKey)).toEqual(['core_fact'])
    expect(workerMemoryAt(db, rev - 1).map((f) => f.factKey)).toEqual(['core_fact'])
    expect(workerMemoryAt(db, rev).map((f) => f.factKey)).toEqual(['core_fact'])

    // Explicit tier options read archival or both
    expect(memoryAt(db, rev, { tiers: ['archival'] }).map((f) => [f.factKey, f.tier])).toEqual([['arch_fact', 'archival']])
    expect(workerMemoryAt(db, rev, { tiers: ['archival'] }).map((f) => [f.factKey, f.tier])).toEqual([['arch_fact', 'archival']])
    expect(workerMemoryAt(db, rev, undefined, ['core', 'archival']).map((f) => [f.factKey, f.tier])).toEqual([
      ['arch_fact', 'archival'],
      ['core_fact', 'core'],
    ])

    // readMemory strips tier for strict V2 protocol compatibility and computes Core-only budgets
    const wireState = readMemory(db)
    expect(wireState.items.every((item) => !('tier' in item))).toBe(true)
    const tieredState = readTieredMemory(db)
    expect(activeMemoryItems(db).find((i) => i.id === archItem.id)?.tier).toBe('archival')
    expect(tieredState.budgets!.archival.usedItems).toBe(1)
    expect(wireState.budgets!.memory.usedBytes).toBe(tieredState.budgets!.memory.usedBytes)
    expect(wireState.budgets!.memory.usedBytes).toBeLessThan(tieredState.budgets!.memory.usedBytes + tieredState.budgets!.archival.usedBytes)

    // Parent source inheritance excludes forgotten/suppressed messages
    const parentId = readMemory(db).items.find((i) => i.factKey === 'core_fact')!.id
    db.prepare('INSERT OR IGNORE INTO memory_item_sources (item_id, message_id) VALUES (?, ?)').run(parentId, msgForgotten.id)
    expect(collectCleanInheritedParentSources(db, [parentId])).toEqual([msgClean.id])
    expect(collectCleanInheritedParentSources(db, [parentId], new Set([msgClean.id]))).toEqual([])

    // Pressure relief state & deferred budget-blocked preservation
    expect(isMemoryPressureReliefNeeded(db)).toBe(false)
    markMemoryPressureReliefNeeded(db)
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)
    const preserved = preserveBudgetBlockedAddsInTx(db, {
      candidates: [{
        operationId: 'op-deferred-1',
        origin: 'review',
        category: 'ongoing_fact',
        bucket: 'memory',
        content: 'Deferred ongoing fact due to pressure',
        sourceMessageIds: [msgClean.id],
      }],
      forgetRevision: 2,
      now,
      redact: (s) => s,
    })
    expect(preserved.preservedCount).toBe(1)
    expect(db.prepare("SELECT scope_note, draft_fact FROM memory_observations WHERE status = 'provisional'").get()).toEqual({
      scope_note: 'deferred:budget_exceeded',
      draft_fact: 'Deferred ongoing fact due to pressure',
    })
    clearMemoryPressureReliefNeeded(db)
    expect(isMemoryPressureReliefNeeded(db)).toBe(false)
  })

  it('recalls archival memories with bilingual scoring, pre-scoring redaction, forgotten-lineage exclusion, pointer eligibility, and LIMIT 64', () => {
    using db = openDatabase(':memory:')
    const dir = tempDir('hch-arch-recall-')
    expect(dir).toBeTruthy()
    initializePrimary(db, now - 10_000)

    const secret = 'sk-proj-canary-987654'
    const redact = (text: string) => text.replaceAll(secret, '[已隐藏]')

    // English & Chinese paraphrase archival rows
    insertArchivalRow(db, {
      handle: 'm1',
      factKey: 'duckdb_migration',
      content: 'Migrating analytics telemetry pipeline to DuckDB with parquet snapshots',
      createdRevision: 1,
      updatedAtMs: now - 5000,
    })
    insertArchivalRow(db, {
      handle: 'm2',
      factKey: 'zh_pipeline',
      content: '用户正在将团队指标监控管线迁移到 DuckDB 并用 parquet 归档',
      createdRevision: 1,
      updatedAtMs: now - 4000,
    })
    insertArchivalRow(db, {
      handle: 'm3',
      factKey: 'zh_noise',
      content: '模型参数调优记录',
      createdRevision: 1,
      updatedAtMs: now - 3000,
    })
    // Secret-containing items: one secret-only, one mixed with non-secret context
    insertArchivalRow(db, {
      handle: 'm4',
      factKey: 'secret_only',
      content: secret,
      createdRevision: 1,
      updatedAtMs: now - 2000,
    })
    insertArchivalRow(db, {
      handle: 'm5',
      factKey: `key_${secret}`,
      content: `Staging token is ${secret} for local proxy`,
      createdRevision: 1,
      updatedAtMs: now - 1500,
    })
    // Oversized factKey (> 160 bytes) -> pointerEligible = false
    insertArchivalRow(db, {
      handle: 'm6',
      factKey: 'k'.repeat(161),
      content: 'Archived Rust workspace cargo profile settings',
      createdRevision: 1,
      updatedAtMs: now - 1000,
    })
    // Superseded row whose head was forgotten -> excluded by recursive forgotten CTE
    const forgottenHeadId = insertArchivalRow(db, {
      handle: 'm7',
      factKey: 'forgotten_chain',
      content: '[forgotten]',
      status: 'forgotten',
      createdRevision: 2,
      retiredRevision: 3,
      updatedAtMs: now - 500,
    })
    insertArchivalRow(db, {
      handle: 'm8',
      factKey: 'forgotten_ancestor',
      content: 'Predecessor DuckDB secret note that must stay hidden',
      status: 'superseded',
      createdRevision: 1,
      retiredRevision: 2,
      supersededById: forgottenHeadId,
      updatedAtMs: now - 600,
    })
    // Core item must NEVER appear in archival recall
    insertArchivalRow(db, {
      handle: 'm9',
      factKey: 'core_only_fact',
      content: 'Core DuckDB active fact',
      tier: 'core',
      createdRevision: 1,
      updatedAtMs: now - 100,
    })

    // 1. English token recall: equal score breaks ties by updatedAtMs DESC (m2 > m1), higher score wins (m1 > m2)
    const enHits = recallArchivalMemories(db, { revision: 1, query: 'DuckDB parquet', redact })
    expect(enHits.map((h) => h.handle)).toEqual(['m2', 'm1'])
    expect(enHits[0]!.pointerEligible).toBe(true)
    const enRankedHits = recallArchivalMemories(db, { revision: 1, query: 'DuckDB analytics parquet', redact })
    expect(enRankedHits.map((h) => h.handle)).toEqual(['m1', 'm2'])

    // 2. Chinese paraphrase recall (non-substring) + 1-bigram noise filtering
    const zhHits = recallArchivalMemories(db, { revision: 1, query: '指标管线迁移模型', redact })
    expect(zhHits.map((h) => h.handle)).toEqual(['m2']) // m3 shares only 1 bigram '模型' -> filtered out!

    // 3. GPT P0-4: secret-only query must NOT match m4 or m5, and placeholder query must NOT match redacted markers
    expect(recallArchivalMemories(db, { revision: 1, query: secret, redact })).toEqual([])
    expect(recallArchivalMemories(db, { revision: 1, query: '已隐藏', redact })).toEqual([])

    // 4. Non-secret query matching m5 returns redacted content & pointerEligible=false because factKey was redacted
    const proxyHits = recallArchivalMemories(db, { revision: 1, query: 'local proxy', redact })
    expect(proxyHits).toHaveLength(1)
    expect(proxyHits[0]).toMatchObject({
      handle: 'm5',
      content: 'Staging token is [已隐藏] for local proxy',
      factKey: 'key_[已隐藏]',
      pointerEligible: false,
    })

    // 5. Oversized factKey (> 160B) marks pointerEligible = false
    const oversizedHits = recallArchivalMemories(db, { revision: 1, query: 'cargo profile', redact })
    expect(oversizedHits).toHaveLength(1)
    expect(oversizedHits[0]).toMatchObject({ handle: 'm6', pointerEligible: false })

    // 6. Recursive forgotten lineage excluded even when querying at revision 1 (when ancestor m8 was active)
    expect(enHits.some((h) => h.handle === 'm8')).toBe(false)

    // 7. limit & maxBytes enforcement
    expect(recallArchivalMemories(db, { revision: 1, query: 'DuckDB', redact, limit: 1 })).toHaveLength(1)
    const firstBytes = Buffer.byteLength(enHits[0]!.content, 'utf8')
    expect(recallArchivalMemories(db, { revision: 1, query: 'DuckDB', redact, limit: 4, maxBytes: firstBytes })).toHaveLength(1)

    // 8. LIMIT 64 scan bound: 65 archival rows -> oldest row beyond top 64 by updated_at_ms DESC is outside scan window
    using capDb = openDatabase(':memory:')
    insertArchivalRow(capDb, {
      handle: 'm_oldest',
      factKey: 'oldest_needle',
      content: 'Unique oldest zebra-horizon archival fact',
      updatedAtMs: now - 10_000,
    })
    for (let i = 0; i < 64; i++) {
      insertArchivalRow(capDb, {
        handle: `m_new_${i}`,
        factKey: `newer_${i}`,
        content: `Newer archival filler ${i}`,
        updatedAtMs: now + i,
      })
    }
    expect(recallArchivalMemories(capDb, { revision: 1, query: 'zebra-horizon', redact })).toEqual([])
    expect(recallArchivalMemories(capDb, { revision: 1, query: 'Newer archival filler 63', redact })[0]?.handle).toBe('m_new_63')
  })
})

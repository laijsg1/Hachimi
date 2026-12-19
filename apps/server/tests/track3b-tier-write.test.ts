import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { readEvaluationMemoryProvenance } from '../src/db/eval-readback-memory-provenance.ts'
import { memoryChanges, overlaySelfMemory, workerMemoryChanges } from '../src/db/memory-diff.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import {
  activeMemoryItems,
  memoryRevision,
  readMemory,
  readTieredMemory,
  recordHumanMemoryMessage,
} from '../src/db/memory-items.ts'
import {
  clearMemoryPressureReliefNeeded,
  coreMemoryPressure,
  isMemoryPressureReliefNeeded,
} from '../src/db/memory-tier-helpers.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { claimWorkerBinding, recordWorkerQuiescence, startWorkerDelivery } from '../src/db/session-bindings.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { formatMcpCapabilitySignature } from '../src/services/broker-tools.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { consolidateLegacyMemory, memoryContext } from '../src/services/memory-migration.ts'
import { writeToolMemory } from '../src/services/memory-tool.ts'

const baseNow = Date.parse('2026-12-18T14:00:00Z')
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const admitOpts = (now: number) => ({
  now,
  runEpoch: 'epoch-1',
  deterministic: false,
  desktop: false,
  maxPromptBytes: 32_768,
})

describe('Track 3b Wave 1.1 Lane 1A — Tiered Memory Writes, Diff/Overlay, Tool, Migration & Provenance', () => {
  it('routes all writers to core by default, enforces live 85% gate per demotion, and allows promotion from any writer', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10_000)
    const msg = insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId,
      role: 'user',
      text: 'Long ongoing project details',
      turnId: null,
      localId: null,
      attachments: [],
      createdAtMs: baseNow - 5000,
    })
    recordHumanMemoryMessage(db, msg.id)

    // 1. Default routing is always 'core' across writers; direct add to 'archival' or 'user' archival is rejected
    const defaultAdd = commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', factKey: 'pref_editor', content: 'Prefers Neovim', sourceMessageIds: [msg.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'fact_core', content: 'Core default item', sourceMessageIds: [msg.id] },
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', tier: 'archival', content: 'Should not add directly to archival', sourceMessageIds: [msg.id] },
      { op: 'add', bucket: 'user', category: 'preference', tier: 'archival', content: 'Should not add user to archival', sourceMessageIds: [msg.id] },
    ], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 4000,
      redact: (s) => s,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
    })
    expect(defaultAdd.applied).toBe(2)
    expect(defaultAdd.dispositions[0]).toMatchObject({ status: 'applied', resultingTier: 'core' })
    expect(defaultAdd.dispositions[1]).toMatchObject({ status: 'applied', resultingTier: 'core' })
    expect(defaultAdd.dispositions[2]).toMatchObject({ status: 'invalid_evidence' })
    expect(defaultAdd.dispositions[3]).toMatchObject({ status: 'invalid_evidence' })

    // 2. Seed enough Core memory to exceed 85% (6093 B of 7168 B) with 2 large demotable items
    // Each ~445 B item; 14 items => ~6230 B (86.9% >= 85%); demoting 1 drops to ~5785 B (80.7% < 85%)!
    const seedEdits = Array.from({ length: 14 }, (_, i) => ({
      op: 'add' as const,
      bucket: 'memory' as const,
      category: 'ongoing_fact' as const,
      factKey: `proj_${i}`,
      content: `Project milestone ${String(i).padStart(2, '0')}: ` + 'x'.repeat(410),
      sourceMessageIds: [msg.id],
    }))
    const seeded = commitMemoryEdits(db, seedEdits, {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 3000,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId },
    })
    expect(seeded.applied).toBe(14)
    expect(coreMemoryPressure(activeMemoryItems(db)).pressured).toBe(true)

    const coreItems = activeMemoryItems(db).filter((i) => i.bucket === 'memory' && i.factKey.startsWith('proj_'))
    const targetA = coreItems[0]!
    const targetB = coreItems[1]!

    // Non-dream writer or dream without allowDemoteToArchival cannot demote core -> archival even under >= 85% pressure
    const reviewerDemote = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [targetA.handle!],
      content: targetA.content,
      tier: 'archival',
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 2500,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId },
      allowDemoteToArchival: true,
    })
    expect(reviewerDemote.applied).toBe(0)
    expect(reviewerDemote.dispositions[0]).toMatchObject({ status: 'invalid_evidence' })

    const dreamWithoutFlag = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [targetA.handle!],
      content: targetA.content,
      tier: 'archival',
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 2400,
      redact: (s) => s,
      author: { kind: 'dream' },
    })
    expect(dreamWithoutFlag.applied).toBe(0)
    expect(dreamWithoutFlag.dispositions[0]).toMatchObject({ status: 'invalid_evidence' })

    // Dream with allowDemoteToArchival: true demotes targetA (dropping Core < 85%), so targetB in SAME batch is rejected!
    const prefItem = activeMemoryItems(db).find((i) => i.bucket === 'user')!
    const batchDemote = commitMemoryEdits(db, [
      {
        op: 'replace',
        bucket: 'user',
        targets: [prefItem.handle!],
        content: prefItem.content,
        tier: 'archival',
      },
      {
        op: 'replace',
        bucket: 'memory',
        targets: [targetA.handle!],
        content: targetA.content,
        tier: 'archival',
      },
      {
        op: 'replace',
        bucket: 'memory',
        targets: [targetB.handle!],
        content: targetB.content,
        tier: 'archival',
      },
    ], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 2000,
      redact: (s) => s,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
    })
    expect(batchDemote.applied).toBe(1)
    expect(batchDemote.dispositions[0]).toMatchObject({ status: 'invalid_evidence' }) // user bucket forbidden
    expect(batchDemote.dispositions[1]).toMatchObject({ status: 'applied', resultingTier: 'archival', tierOnlyTransition: true })
    expect(batchDemote.dispositions[2]).toMatchObject({ status: 'invalid_evidence' }) // Core dropped below 85% after targetA!
    expect(coreMemoryPressure(activeMemoryItems(db)).pressured).toBe(false)

    // Any writer (e.g. reviewer) can promote archival -> core
    const archivedHandle = batchDemote.dispositions[1]!.handle!
    const promoted = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [archivedHandle],
      content: targetA.content,
      tier: 'core',
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 1000,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId },
    })
    expect(promoted.applied).toBe(1)
    expect(promoted.dispositions[0]).toMatchObject({
      status: 'applied',
      resultingTier: 'core',
      tierOnlyTransition: true,
    })
  })

  it('inherits clean sources & factKey ONLY on 1-to-1 tier-only transitions, preserving semantic replacement direct-vs-lineage split', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10_000)
    const cleanMsg = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Clean origin', turnId: null, localId: null, attachments: [], createdAtMs: baseNow - 9000,
    })
    const forgetMsg = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'Forgotten secret origin', turnId: null, localId: null, attachments: [], createdAtMs: baseNow - 8000,
    })
    const newMsg = insertTimelineMessage(db, {
      id: randomUUID(), sessionId, role: 'user', text: 'New semantic evidence', turnId: null, localId: null, attachments: [], createdAtMs: baseNow - 7000,
    })
    recordHumanMemoryMessage(db, cleanMsg.id)
    recordHumanMemoryMessage(db, forgetMsg.id)
    recordHumanMemoryMessage(db, newMsg.id)

    // Seed pressure + two tracked facts: 'city_stay' (semantic replace) and 'tier_fact' (1-to-1 tier transition)
    const filler = Array.from({ length: 14 }, (_, i) => ({
      op: 'add' as const,
      bucket: 'memory' as const,
      category: 'ongoing_fact' as const,
      factKey: `fill_${i}`,
      content: `Pressure filler ${i}: ` + 'a'.repeat(420),
      sourceMessageIds: [cleanMsg.id],
    }))
    commitMemoryEdits(db, [
      ...filler,
      {
        op: 'add',
        bucket: 'memory',
        category: 'ongoing_fact',
        factKey: 'city_stay',
        content: 'Lives in Tokyo',
        sourceMessageIds: [cleanMsg.id],
      },
      {
        op: 'add',
        bucket: 'memory',
        category: 'ongoing_fact',
        factKey: 'tier_fact',
        content: 'Uses DuckDB for local analytics',
        sourceMessageIds: [cleanMsg.id],
      },
      {
        op: 'add',
        bucket: 'memory',
        category: 'ongoing_fact',
        factKey: 'secret_item',
        content: 'Forgotten secret',
        sourceMessageIds: [forgetMsg.id],
      },
    ], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 6000,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId },
    })

    const tierItem = activeMemoryItems(db).find((i) => i.factKey === 'tier_fact')!
    const cityItem = activeMemoryItems(db).find((i) => i.factKey === 'city_stay')!
    const secretItem = activeMemoryItems(db).find((i) => i.factKey === 'secret_item')!
    // Attach forgetMsg to tierItem as well, then forget secretItem so forgetMsg becomes suppressed
    db.prepare('INSERT OR IGNORE INTO memory_item_sources(item_id, message_id) VALUES (?, ?)').run(tierItem.id, forgetMsg.id)
    forgetMemoryItem(db, secretItem.id, baseNow - 5000)

    // Same-tier identical-content replace is still rejected as duplicate
    const dupSameTier = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [tierItem.handle!],
      content: tierItem.content,
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 4000,
      redact: (s) => s,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
    })
    expect(dupSameTier.applied).toBe(0)
    expect(dupSameTier.dispositions[0]).toMatchObject({ status: 'duplicate', duplicateKind: 'exact_content' })

    // 1-to-1 tier-only demotion bypasses duplicate check, preserves factKey, links superseded_by_id, and inherits cleanMsg (excluding forgetMsg)
    const demoted = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [tierItem.handle!],
      content: '  Uses DuckDB for local analytics ',
      tier: 'archival',
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 3000,
      redact: (s) => s,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
    })
    expect(demoted.applied).toBe(1)
    const demotedDisp = demoted.dispositions[0]!
    expect(demotedDisp).toMatchObject({ status: 'applied', resultingTier: 'archival', tierOnlyTransition: true })
    expect(demotedDisp.handle).not.toBe(tierItem.handle)
    const demotedRow = activeMemoryItems(db).find((i) => i.id === demotedDisp.itemId)!
    expect(demotedRow.factKey).toBe('tier_fact')
    expect(db.prepare('SELECT superseded_by_id FROM memory_items WHERE id = ?').get(tierItem.id)).toEqual({ superseded_by_id: demotedRow.id })

    // Normal semantic replacement (Tokyo -> Kyoto) does NOT copy predecessor sources into direct memory_item_sources!
    const semantic = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [cityItem.handle!],
      content: 'Moved to Kyoto',
      sourceMessageIds: [newMsg.id],
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 2000,
      redact: (s) => s,
      author: { kind: 'dream' },
    })
    expect(semantic.applied).toBe(1)
    expect(semantic.dispositions[0]).toMatchObject({ status: 'applied', resultingTier: 'core' })
    expect(semantic.dispositions[0]!.tierOnlyTransition).toBeUndefined()

    const prov = readEvaluationMemoryProvenance(db)
    const archProv = prov[demotedRow.id]!
    expect(archProv.tier).toBe('archival')
    expect(archProv.tierOnlyTransition).toBe(true)
    expect(archProv.replacedItemIds).toEqual([tierItem.id])
    expect(archProv.directSourceMessageIds).toEqual([cleanMsg.id])
    expect(archProv.lineageSourceMessageIds).toEqual([cleanMsg.id])
    expect('content' in archProv).toBe(false)

    const kyotoProv = prov[semantic.dispositions[0]!.itemId!]!
    expect(kyotoProv.tier).toBe('core')
    expect(kyotoProv.tierOnlyTransition).toBe(false)
    expect(kyotoProv.replacedItemIds).toEqual([cityItem.id])
    expect(kyotoProv.directSourceMessageIds).toEqual([newMsg.id])
    expect(kyotoProv.lineageSourceMessageIds).toEqual([cleanMsg.id])
    expect('content' in kyotoProv).toBe(false)
  })

  it('enforces independent Core vs Archival budgets (16 KiB & 64 items) and marks pressure relief on Core memory budget_exceeded', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, baseNow - 10_000)

    // Fill Core memory near 7168 B (15 * ~465 B = 6975 B)
    const coreSeed = Array.from({ length: 15 }, (_, i) => ({
      op: 'add' as const,
      bucket: 'memory' as const,
      category: 'ongoing_fact' as const,
      factKey: `c_${i}`,
      content: `Core item ${String(i).padStart(2, '0')} ` + 'c'.repeat(440),
    }))
    commitMemoryEdits(db, coreSeed, {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 8000,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId },
    })

    // Adding another Core memory item hits budget_exceeded AND sets memory_pressure_relief_needed without mutating memory_observations
    expect(isMemoryPressureReliefNeeded(db)).toBe(false)
    const overCore = commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Overflow core fact ' + 'o'.repeat(300),
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 7000,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId },
    })
    expect(overCore.applied).toBe(0)
    expect(overCore.error).toBe('memory_budget_exceeded')
    expect(overCore.dispositions[0]).toMatchObject({ status: 'budget_exceeded' })
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)
    expect(db.prepare('SELECT count(*) AS n FROM memory_observations').get()?.n).toBe(0)

    clearMemoryPressureReliefNeeded(db)
    expect(isMemoryPressureReliefNeeded(db)).toBe(false)

    // Core memory is still >= 85%, so Dream can demote one Core item into Archival independently of Core user/memory limits
    const firstCore = activeMemoryItems(db)[0]!
    const demoteOne = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [firstCore.handle!],
      content: firstCore.content,
      tier: 'archival',
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 6000,
      redact: (s) => s,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
    })
    expect(demoteOne.applied).toBe(1)

    // Promoting an archival item back to Core when Core memory would exceed 7168 B fails Core budget & sets pressure relief
    const fillerAgain = commitMemoryEdits(db, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'New core fact filling freed slot ' + 'f'.repeat(420),
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 5500,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId },
    })
    expect(fillerAgain.applied).toBe(1)
    const archHandle = demoteOne.dispositions[0]!.handle!
    const overPromote = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [archHandle],
      content: firstCore.content,
      tier: 'core',
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 5000,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId },
    })
    expect(overPromote.applied).toBe(0)
    expect(overPromote.error).toBe('memory_budget_exceeded')
    expect(isMemoryPressureReliefNeeded(db)).toBe(true)

    // Archival 64-item cap is enforced independently even when archival bytes << 16 KiB
    using itemCapDb = openDatabase(':memory:')
    for (let i = 0; i < 64; i++) {
      itemCapDb.prepare(`
        INSERT INTO memory_items(id, handle, category, fact_key, content, status, tier, created_revision, created_at_ms, updated_at_ms)
        VALUES (?, ?, 'ongoing_fact', ?, ?, 'active', 'archival', 1, ?, ?)
      `).run(randomUUID(), `m${i + 1}`, `arch_k_${i}`, `tiny-${i}`, baseNow, baseNow)
    }
    const coreInCapDb = commitMemoryEdits(itemCapDb, [{
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      content: 'Core pressure item ' + 'p'.repeat(450),
    }, ...Array.from({ length: 13 }, (_, i) => ({
      op: 'add' as const,
      bucket: 'memory' as const,
      category: 'ongoing_fact' as const,
      content: `Cap core ${i} ` + 'q'.repeat(450),
    }))], {
      snapshotRevision: memoryRevision(itemCapDb),
      now: baseNow - 4000,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId: initializePrimary(itemCapDb, baseNow - 5000) },
    })
    expect(coreInCapDb.applied).toBe(14)
    const demote65th = commitMemoryEdits(itemCapDb, [{
      op: 'replace',
      bucket: 'memory',
      targets: [coreInCapDb.dispositions[0]!.handle!],
      content: 'Core pressure item ' + 'p'.repeat(450),
      tier: 'archival',
    }], {
      snapshotRevision: memoryRevision(itemCapDb),
      now: baseNow - 3000,
      redact: (s) => s,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
    })
    expect(demote65th.applied).toBe(0)
    expect(demote65th.error).toBe('memory_budget_exceeded')
  })

  it('emits zero memoryDiff lines on archive-only edits, filters overlaySelfMemory to core, and handles tool/migration/bootstrap', async () => {
    const dir = tempDir('hch-tier-diff-')
    using db = openDatabase(':memory:')
    const primary = initializePrimary(db, baseNow - 10_000)
    const env = {
      account: randomUUID(), credential: 'fingerprint', backend: 'local', cwd: '/isolated', project: null,
      reportScope: randomUUID(), profile: 'scoped', mcp: formatMcpCapabilitySignature({ v: 2, connectors: {}, serverNames: {} }), digest: 'policy',
    }
    const select = { inputDigest: 'd'.repeat(64), accept: () => undefined }
    const createdThread = transaction(db, () => createTaskThreadInTransaction(
      db,
      primary,
      { localId: 'create', text: 'Worker thread start' },
      { now: baseNow - 9000, runEpoch: 'epoch-1', maxPromptBytes: 32_768 },
      { key: 'test-thread' },
    ))
    if (createdThread.result !== 'created') throw new Error('failed to create thread')
    const task1 = claimTask(db, primary, 'worker', 'epoch-1', baseNow - 8500)!
    const { lease } = claimWorkerBinding(db, task1, 1, env, select)!
    startWorkerDelivery(db, lease, { sessionId: randomUUID(), model: 'neon', thought: 'medium', providerVersion: '1' })
    const deliveryRowId = Number(db.prepare('SELECT rowid FROM session_deliveries WHERE id = ?').get(lease.deliveryId)!.rowid)

    // Seed 15 Core memory items (> 90% Core) so Dream can demote two while staying >= 85% before the second demotion
    const msg = insertTimelineMessage(db, {
      id: randomUUID(), sessionId: primary, role: 'user', text: 'Update my archived project note', turnId: null, localId: null, attachments: [], createdAtMs: baseNow - 8000,
    })
    recordHumanMemoryMessage(db, msg.id)
    commitMemoryEdits(db, Array.from({ length: 15 }, (_, i) => ({
      op: 'add' as const,
      bucket: 'memory' as const,
      category: 'ongoing_fact' as const,
      factKey: `diff_${i}`,
      content: `Diff item ${i}: ` + 'd'.repeat(430),
      sourceMessageIds: [msg.id],
    })), {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 7500,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId: primary },
    })

    const revBeforeDemote = memoryRevision(db)
    const firstCore = activeMemoryItems(db)[0]!
    const demote = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [firstCore.handle!],
      content: firstCore.content,
      tier: 'archival',
    }], {
      snapshotRevision: revBeforeDemote,
      now: baseNow - 7000,
      redact: (s) => s,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
    })
    expect(demote.applied).toBe(1)
    const archHandle = demote.dispositions[0]!.handle!
    const revAfterDemote = memoryRevision(db)

    // Demotion emits a clean removal from Core
    expect(workerMemoryChanges(db, lease.homeScope, revBeforeDemote, revAfterDemote)).toEqual([`- [${firstCore.handle}]`])

    // Archive-only replacement + reinforce emit ZERO resident delta lines
    const archReplace = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [archHandle],
      content: 'Archived summary updated in place',
    }], {
      snapshotRevision: revAfterDemote,
      now: baseNow - 6500,
      redact: (s) => s,
      author: { kind: 'reviewer', sessionId: primary },
    })
    expect(archReplace.applied).toBe(1)
    expect(archReplace.dispositions[0]).toMatchObject({ resultingTier: 'archival' })
    const revAfterArchReplace = memoryRevision(db)
    expect(workerMemoryChanges(db, lease.homeScope, revAfterDemote, revAfterArchReplace)).toEqual([])
    expect(memoryChanges(db, new Set(), [{ category: 'ongoing_fact', factKey: 'x', content: 'hidden', tier: 'archival' }])).toEqual([])

    // Self-write archival replacement AND self-write core add during a live delivery:
    // overlaySelfMemory must include the core add and NEVER leak the archival replacement
    const archItem2 = activeMemoryItems(db).find((i) => i.tier === 'archival')!
    const selfWrites = commitMemoryEdits(db, [
      {
        op: 'replace',
        bucket: 'memory',
        targets: [archItem2.handle!],
        content: 'Self-updated archived note',
      },
      {
        op: 'add',
        bucket: 'user',
        category: 'preference',
        content: 'Self-added core preference',
      },
    ], {
      snapshotRevision: revAfterArchReplace,
      now: baseNow - 6000,
      redact: (s) => s,
      author: { kind: 'thread', scope: lease.homeScope, deliveryId: deliveryRowId, turnId: task1.id },
    })
    expect(selfWrites.applied).toBe(2)
    expect(selfWrites.dispositions[0]).toMatchObject({ resultingTier: 'archival' })
    expect(selfWrites.dispositions[1]).toMatchObject({ resultingTier: 'core' })
    const selfCoreHandle = selfWrites.dispositions[1]!.handle!

    // Finish task1 cleanly so session_deliveries is 'committed', then check overlaySelfMemory & workerMemoryChanges:
    // core self-add IS overlaid (zero self-echo in workerMemoryChanges), while archival self-replace NEVER leaks into known!
    recordWorkerQuiescence(db, lease, { processId: 'proc-1', processGeneration: 1, modelCallMs: baseNow - 5600, contextTokens: 100 })
    completeTask(db, task1, 'completed', baseNow - 5500, null, { text: 'done', attachments: [] })
    const overlaid = overlaySelfMemory(db, new Set(['m2']), lease.homeScope, revAfterArchReplace)
    expect(overlaid).toEqual(new Set(['m2', selfCoreHandle]))
    expect(workerMemoryChanges(db, lease.homeScope, revAfterArchReplace, memoryRevision(db))).toEqual([])
    const admitted = admitPrimaryMessage(db, primary, { localId: 'tool-arch', text: 'Update my archived project note' }, admitOpts(baseNow - 5000))
    expect(admitted.result).toBe('created')
    const routerTask = claimTask(db, primary, 'router', 'epoch-1', baseNow - 4900)!
    db.prepare('INSERT INTO router_sessions(primary_session_id) VALUES(?)').run(primary)
    db.prepare(`INSERT INTO session_bindings(home_scope,router_id,account_id,credential_fingerprint,storage_backend,cwd,tool_profile,mcp_signature,environment_digest,version,status,owner_turn_id,owner_generation,owner_epoch)
      VALUES('scope-r',?,'acct-1','fp-1','local','/tmp','router','mcp','env',1,'busy',?,?,?)`)
      .run(primary, routerTask.id, routerTask.generation, routerTask.runEpoch)
    db.prepare(`INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
      VALUES('del-r','scope-r',?,?,1,?,1,?,'[]','{"revision":1,"privacy":0}','sending')`)
      .run(routerTask.id, routerTask.generation, routerTask.runEpoch, routerTask.userMessageId)

    const toolCtx = { db, vault: createVaultStore(dir, join(dir, 'keys')), events: createGatewayEvents() }
    const currentArch = activeMemoryItems(db).find((i) => i.tier === 'archival')!
    const toolKeepArch = await writeToolMemory(toolCtx, routerTask, 'router', 'memory:keep-arch', {
      action: 'replace',
      target: 'memory',
      targetId: currentArch.handle!,
      content: 'Tool updated archived note via old handle',
    })
    expect(toolKeepArch).toMatchObject({ ok: true })
    if (!('handle' in toolKeepArch)) throw new Error('expected handle in toolKeepArch')
    const updatedArch = activeMemoryItems(db).find((i) => i.handle === toolKeepArch.handle)!
    expect(updatedArch.tier).toBe('archival')

    // Promote archival -> core via writeToolMemory (with explicit tier: 'core') and verify memoryChanges emits '+'
    const revBeforePromote = memoryRevision(db)
    const toolPromote = await writeToolMemory(toolCtx, routerTask, 'router', 'memory:promote', {
      action: 'replace',
      target: 'memory',
      oldText: 'Tool updated archived note',
      content: 'Promoted back to core',
      tier: 'core',
    })
    expect(toolPromote).toMatchObject({ ok: true })
    if (!('handle' in toolPromote)) throw new Error('expected handle in toolPromote')
    const promotedRow = activeMemoryItems(db).find((i) => i.handle === toolPromote.handle)!
    expect(promotedRow.tier).toBe('core')
    const revAfterPromote = memoryRevision(db)
    expect(workerMemoryChanges(db, 'other-scope', revBeforePromote, revAfterPromote)).toEqual([
      `+ [${promotedRow.handle}] Promoted back to core`,
    ])

    // Demote one item again so we have both archival and core items, then audit memoryContext & consolidateLegacyMemory
    const coreToArchive = activeMemoryItems(db).find((i) => i.factKey === 'diff_1')!
    const demote2 = commitMemoryEdits(db, [{
      op: 'replace',
      bucket: 'memory',
      targets: [coreToArchive.handle!],
      content: coreToArchive.content,
      tier: 'archival',
    }], {
      snapshotRevision: memoryRevision(db),
      now: baseNow - 4000,
      redact: (s) => s,
      author: { kind: 'dream' },
      allowDemoteToArchival: true,
    })
    expect(demote2.applied).toBe(1)

    // memoryContext (used by gatewayExecutor bootstrap) must NEVER include archival items
    const bootstrapCtx = await memoryContext(db, dir, memoryRevision(db))
    const bootstrapText = bootstrapCtx.map((b) => b.text).join('\n')
    expect(bootstrapText).toContain('Promoted back to core')
    expect(bootstrapText).not.toContain(coreToArchive.content)

    // consolidateLegacyMemory shrinks ONLY over-budget Core items and ignores archival items
    // Push Core memory over 7168 B by seeding legacy-style oversized core item directly, keeping archival intact
    db.prepare(`
      INSERT INTO memory_items(id, handle, category, fact_key, content, status, tier, created_revision, created_at_ms, updated_at_ms)
      VALUES (?, 'm999', 'ongoing_fact', 'legacy_over', ?, 'active', 'core', ?, ?, ?)
    `).run(randomUUID(), 'Oversized core ' + 'z'.repeat(480), memoryRevision(db), baseNow - 3500, baseNow - 3500)
    db.prepare(`
      INSERT INTO memory_items(id, handle, category, fact_key, content, status, tier, created_revision, created_at_ms, updated_at_ms)
      VALUES (?, 'm998', 'ongoing_fact', 'legacy_over_2', ?, 'active', 'core', ?, ?, ?)
    `).run(randomUUID(), 'Oversized core 2 ' + 'w'.repeat(480), memoryRevision(db), baseNow - 3500, baseNow - 3500)

    const seenHandlesInConsolidation: string[] = []
    const infer = vi.fn<ModelTierChannel['infer']>(async (_tier, prompt) => {
      const items = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { handle: string; content: string }[]
      seenHandlesInConsolidation.push(...items.map((i) => i.handle))
      return JSON.stringify({ merges: [{ targets: items.map((i) => i.handle), content: 'Consolidated core summary' }] })
    })
    const consolidated = await consolidateLegacyMemory(db, {
      channel: { infer },
      vault: createVaultStore(dir, join(dir, 'keys')),
      shutdown: new AbortController().signal,
    })
    expect(consolidated.status).toBe('complete')
    expect(seenHandlesInConsolidation).not.toContain(demote2.dispositions[0]!.handle!)
    expect(readTieredMemory(db).items.find((i) => i.handle === demote2.dispositions[0]!.handle!)?.tier).toBe('archival')
    expect(readMemory(db).budgets!.memory.usedBytes).toBeLessThanOrEqual(7168)

    // Keep taskThread referenced to verify thread follow-up works cleanly
    admitTaskThreadMessage(db, createdThread.taskThread.sessionId, { localId: 't-follow', text: 'next' }, {
      now: baseNow - 3000, runEpoch: 'epoch-1', maxPromptBytes: 32_768,
    })
  })
})

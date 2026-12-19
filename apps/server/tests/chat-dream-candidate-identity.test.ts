import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatTopicHashSuppression,
  hashChatTopicKey,
  isCandidateTopicKeySuppressed,
  normalizeChatSuppressionFingerprint,
  normalizeChatTopicKey,
  recordCandidateTopicHashSuppression,
} from '../src/db/ambient-watch-chat.ts'
import { createAmbientWatch } from '../src/db/ambient-watch.ts'
import { getAmbientGrant } from '../src/db/ambient.ts'
import {
  chatMaxVisibleCandidatesForDream,
  expireStaleChatCandidates,
  hasForgetSuppression,
  listActiveChatCandidates,
  listVisibleChatCandidatesForDream,
} from '../src/db/chat-dream-corpus.ts'
import { cascadeForgetChatRadarSync, commitChatForgetSweep } from '../src/db/chat-dream-forget.ts'
import { mergeTopicHashes } from '../src/db/chat-dream-topic-hash.ts'
import { openDatabase } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from '../src/db/migration-chat-dream-radar.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { buildChatRadarDreamPayload } from '../src/services/chat-dream-helpers.ts'
import {
  chatDreamCandidateUpsertSchema,
  chatDreamPrompt,
  chatFastExtractSchema,
  chatRadarDreamReplySchema,
} from '../src/services/chat-dream-prompts.ts'

const now = Date.parse('2026-12-18T12:00:00Z')
const hourMs = 3_600_000
const dayMs = 86_400_000

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createReadyVault(dir: string) {
  const keysPath = join(dir, 'keys.json')
  writeFileSync(keysPath, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  return createVaultStore(dir, keysPath)
}

function addHumanTurn(
  db: ReturnType<typeof openDatabase>,
  sessionId: string,
  text: string,
  createdAtMs: number,
) {
  const userId = randomUUID()
  const turnId = randomUUID()
  const msg = insertTimelineMessage(db, {
    id: userId,
    sessionId,
    role: 'user',
    text,
    turnId: null,
    localId: null,
    attachments: [],
    createdAtMs,
  })
  db.prepare(`
    INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms, ended_at_ms)
    VALUES (?, ?, ?, 'completed', 'test-epoch', ?, ?)
  `).run(turnId, sessionId, userId, createdAtMs, createdAtMs)
  db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(turnId, userId)
  recordHumanMemoryMessage(db, userId)
  return msg
}

function insertCandidate(
  db: ReturnType<typeof openDatabase>,
  params: {
    id?: string
    topicKey: string
    title?: string
    anchor?: string
    status?: 'active' | 'promoted_memory' | 'promoted_watch' | 'suppressed' | 'expired'
    evidenceMessageIds?: string[]
    episodeKeys?: string[]
    mergedTopicHashes?: string[]
    expiresAtMs?: number
    updatedAtMs?: number
    guardCheckedForgetRevision?: number
  },
) {
  const id = params.id ?? randomUUID()
  const updatedAtMs = params.updatedAtMs ?? now - hourMs
  db.prepare(`
    INSERT INTO chat_interest_candidates (
      id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
      evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json,
      first_evidence_at_ms, last_evidence_at_ms, expires_at_ms,
      guard_checked_forget_revision, status, updated_at_ms
    ) VALUES (?, ?, ?, ?, 'topic', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.topicKey,
    params.title ?? `Title for ${params.topicKey}`,
    params.anchor ?? `Anchor for ${params.topicKey}`,
    JSON.stringify(params.evidenceMessageIds ?? []),
    JSON.stringify(params.episodeKeys ?? ['ep-1']),
    JSON.stringify(params.mergedTopicHashes ?? []),
    updatedAtMs,
    updatedAtMs,
    params.expiresAtMs ?? now + 10 * dayMs,
    params.guardCheckedForgetRevision ?? 0,
    params.status ?? 'active',
    updatedAtMs,
  )
  return id
}

describe('Chat Dream Candidate Identity, Opaque Tombstones, Indirect Cascade & Strict Schema Parsing', () => {
  it('unifies topic key normalization across 180-char NFKC drift and checks topic_hash:<sha256> alongside plaintext in hasForgetSuppression', () => {
    using db = openDatabase(':memory:')
    initializePrimary(db, now - dayMs)

    // NFKC expansion ("ﬁ" -> "fi") right around the 180-char boundary must hash identically across helpers
    const rawLongSlug = `  Ｔｏｐｉｃ:${'x'.repeat(170)}ﬁzzzzz  `
    const normalized = normalizeChatTopicKey(rawLongSlug)
    expect(normalized.length).toBeLessThanOrEqual(180)
    expect(normalizeChatSuppressionFingerprint(rawLongSlug, 180)).toBe(normalized)

    expect(recordCandidateTopicHashSuppression(db, rawLongSlug, now)).toBe(true)
    expect(hasForgetSuppression(db, rawLongSlug)).toBe(true)
    expect(hasForgetSuppression(db, normalized)).toBe(true)
    expect(hasForgetSuppression(db, formatTopicHashSuppression(rawLongSlug))).toBe(true)
    expect(isCandidateTopicKeySuppressed(db, rawLongSlug)).toBe(true)
    expect(hasForgetSuppression(db, 'topic:unrelated')).toBe(false)

    // Plaintext suppressions remain 100% compatible
    db.prepare(`
      INSERT INTO chat_radar_suppressions (id, kind, fingerprint, entity_key, title_hint, created_at_ms)
      VALUES (?, 'forget', 'rust-lang/rust', 'repo:rust-lang/rust', '', ?)
    `).run(randomUUID(), now)
    expect(hasForgetSuppression(db, 'Rust-Lang/Rust')).toBe(true)
    expect(hasForgetSuppression(db, 'other', 'REPO:Rust-Lang/Rust')).toBe(true)
  })

  it('lists active + promoted_memory candidates capped at 24 ordered by updated_at_ms DESC while keeping listActiveChatCandidates active-only and clearing aliases on expiry', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 2 * dayMs)
    const cleanMsg = addHumanTurn(db, sessionId, 'Clean message', now - hourMs)

    // Insert 28 non-expired visible candidates (mix of active and promoted_memory) plus promoted_watch, expired, suppressed
    for (let i = 0; i < 15; i++) {
      insertCandidate(db, {
        topicKey: `active-topic-${i}`,
        status: 'active',
        evidenceMessageIds: [cleanMsg.id],
        updatedAtMs: now - (30 - i) * 1000,
      })
    }
    for (let i = 0; i < 13; i++) {
      insertCandidate(db, {
        topicKey: `promoted-mem-${i}`,
        status: 'promoted_memory',
        evidenceMessageIds: [cleanMsg.id],
        mergedTopicHashes: [hashChatTopicKey(`alias-mem-${i}`)],
        updatedAtMs: now - (15 - i) * 1000,
      })
    }
    const watchId = insertCandidate(db, {
      topicKey: 'promoted-watch-topic',
      status: 'promoted_watch',
      evidenceMessageIds: [cleanMsg.id],
      updatedAtMs: now - 500,
    })
    const expiredPromotedId = insertCandidate(db, {
      topicKey: 'expired-promoted-mem',
      status: 'promoted_memory',
      evidenceMessageIds: [cleanMsg.id],
      mergedTopicHashes: [hashChatTopicKey('expired-alias')],
      expiresAtMs: now - 1,
      updatedAtMs: now - 400,
    })
    const expiredActiveId = insertCandidate(db, {
      topicKey: 'expired-active',
      status: 'active',
      evidenceMessageIds: [cleanMsg.id],
      mergedTopicHashes: [hashChatTopicKey('expired-active-alias')],
      expiresAtMs: now - 1,
      updatedAtMs: now - 300,
    })

    // listActiveChatCandidates remains 100% active-only
    const activeOnly = listActiveChatCandidates(db, now)
    expect(activeOnly).toHaveLength(15)
    expect(activeOnly.every((c) => c.status === 'active')).toBe(true)

    // listVisibleChatCandidatesForDream returns active + promoted_memory, capped at 24, ordered by updated_at_ms DESC
    expect(chatMaxVisibleCandidatesForDream).toBe(24)
    const visible = listVisibleChatCandidatesForDream(db, now)
    expect(visible).toHaveLength(24)
    expect(visible.some((c) => c.status === 'active')).toBe(true)
    expect(visible.some((c) => c.status === 'promoted_memory')).toBe(true)
    expect(visible.some((c) => c.id === watchId || c.id === expiredPromotedId || c.id === expiredActiveId)).toBe(false)
    for (let i = 1; i < visible.length; i++) {
      expect(visible[i - 1]!.updatedAtMs).toBeGreaterThanOrEqual(visible[i]!.updatedAtMs)
    }
    expect(visible[0]!.candidateId).toBe(visible[0]!.id)
    expect(visible[0]!.topicKey).toBe('promoted-mem-12')
    expect(visible[0]!.mergedTopicHashes).toEqual([hashChatTopicKey('alias-mem-12')])

    // expireStaleChatCandidates handles both active and promoted_memory and clears merged_topic_hashes_json
    const expiredCount = expireStaleChatCandidates(db, now)
    expect(expiredCount).toBe(2)
    expect(db.prepare('SELECT status, merged_topic_hashes_json FROM chat_interest_candidates WHERE id = ?').get(expiredPromotedId))
      .toEqual({ status: 'expired', merged_topic_hashes_json: '[]' })
    expect(db.prepare('SELECT status, merged_topic_hashes_json FROM chat_interest_candidates WHERE id = ?').get(expiredActiveId))
      .toEqual({ status: 'expired', merged_topic_hashes_json: '[]' })
  })

  it('suppressCandidateRow wipes plaintext slugs including suppressed:* to opaque tombstones and hashes primary + >16 aliases even when vault is locked', () => {
    const dir = tempDir('hch-opaque-tombstone-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - 2 * dayMs)
    const msg = addHumanTurn(db, sessionId, 'Discuss secret-slug and 20 aliases', now - hourMs)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Tracking project omega', sourceMessageIds: [msg.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 30 * 60_000, redact: (t) => t, author: { kind: 'dream' } })
    const memItem = readMemory(db).items[0]!

    const aliases = Array.from({ length: 20 }, (_, i) => `alias-lang-${i}`)
    const mergedHashes = mergeTopicHashes('[]', ...aliases)
    expect(mergedHashes).toHaveLength(20)

    // Intentionally start raw topic_key with "suppressed:" (Stage 3 P0 #3)
    const candId = insertCandidate(db, {
      topicKey: 'suppressed:secret',
      title: 'Secret Candidate',
      anchor: 'Secret Anchor',
      evidenceMessageIds: [msg.id],
      mergedTopicHashes: mergedHashes,
    })

    // Lock the vault and forget with skipTextGuard=true
    writeFileSync(join(dir, 'vault.enc'), '{}')
    const lockedVault = createVaultStore(dir, join(dir, 'missing.keys.json'))
    expect(lockedVault.status().status).toBe('locked')

    forgetMemoryItem(db, memItem.id, now, { skipTextGuard: true })

    const row = db.prepare(`
      SELECT topic_key, title, anchor, evidence_message_ids_json, episode_keys_json, merged_topic_hashes_json, status
      FROM chat_interest_candidates WHERE id = ?
    `).get(candId) as {
      topic_key: string
      title: string
      anchor: string
      evidence_message_ids_json: string
      episode_keys_json: string
      merged_topic_hashes_json: string
      status: string
    }
    expect(row.status).toBe('suppressed')
    expect(row.topic_key).toMatch(/^suppressed:[0-9a-f-]{36}$/)
    expect(row.topic_key).not.toBe('suppressed:secret')
    expect(row.title).toBe('')
    expect(row.anchor).toBe('')
    expect(row.evidence_message_ids_json).toBe('[]')
    expect(row.episode_keys_json).toBe('[]')
    expect(row.merged_topic_hashes_json).toBe('[]')

    // Primary slug AND all 20 aliases are hashed and blocked even while vault is locked
    expect(hasForgetSuppression(db, 'suppressed:secret')).toBe(true)
    expect(isCandidateTopicKeySuppressed(db, 'suppressed:secret')).toBe(true)
    for (const alias of aliases) {
      expect(hasForgetSuppression(db, alias)).toBe(true)
      expect(isCandidateTopicKeySuppressed(db, alias)).toBe(true)
    }

    // No plaintext slug remains in chat_radar_suppressions
    const supRows = db.prepare("SELECT fingerprint, entity_key, title_hint FROM chat_radar_suppressions WHERE kind = 'forget' AND entity_key IS NULL").all() as Array<{
      fingerprint: string
      entity_key: string | null
      title_hint: string
    }>
    expect(supRows.length).toBe(21)
    for (const sup of supRows) {
      expect(sup.fingerprint).toMatch(/^topic_hash:[0-9a-f]{64}$/)
      expect(sup.title_hint).toBe('')
    }
    expect(listVisibleChatCandidatesForDream(db, now)).toEqual([])
    void vault
  })

  it('Stage 3 P0 #4: sync forget via watch secondary source AND async commitChatForgetSweep via matchedExchangeIds both cascade and suppress referencing candidates', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, now - 3 * dayMs)
    const chatGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)!

    // 1. Sync forget hitting ONLY a watch secondary source (watch_sources) -> must cascade to candidate referencing ONLY that secondary message
    const mPrimary = addHumanTurn(db, sessionId, 'Watch primary turn', now - 2 * dayMs)
    const mSecondary = addHumanTurn(db, sessionId, 'Watch secondary turn', now - 2 * dayMs + 5000)
    const watchRes = createAmbientWatch(db, chatGrant, {
      title: 'Secondary Source Watch',
      ...planPublicSearch('repo', 'example-org/secondary-repo')!,
    }, now - dayMs)
    expect(watchRes.status).toBe('created')
    db.prepare("UPDATE watch_items SET source_object_id = ?, origin = 'chat_dream' WHERE id = ?")
      .run(`chat_msg:${mPrimary.id}`, watchRes.watch!.id)
    db.prepare(`
      INSERT INTO watch_sources (source_grant_id, source_object_id, watch_id, source_object_version, grant_generation, updated_at_ms)
      VALUES (?, ?, ?, '1', ?, ?)
    `).run(CHAT_AMBIENT_GRANT_ID, `chat_msg:${mSecondary.id}`, watchRes.watch!.id, chatGrant.grantGeneration, now - dayMs)

    const syncCandId = insertCandidate(db, {
      topicKey: 'topic:secondary-only-cand',
      title: 'Unrelated Title',
      evidenceMessageIds: [mSecondary.id],
      mergedTopicHashes: [hashChatTopicKey('alias:secondary-only')],
    })

    // Sync forget only knows mPrimary (e.g. locked vault forget with empty guardTexts)
    const syncRes = cascadeForgetChatRadarSync(db, {
      forgottenItemIds: [],
      forgottenMessageIds: [mPrimary.id],
      guardTexts: [],
      revision: 1,
      now: now - hourMs,
      skipTextGuard: true,
    })
    expect(syncRes.erasedWatchIds).toContain(watchRes.watch!.id)
    expect(syncRes.suppressedCandidateIds).toContain(syncCandId)
    expect(db.prepare('SELECT status, topic_key FROM chat_interest_candidates WHERE id = ?').get(syncCandId))
      .toMatchObject({ status: 'suppressed' })
    expect(hasForgetSuppression(db, 'topic:secondary-only-cand')).toBe(true)
    expect(hasForgetSuppression(db, 'alias:secondary-only')).toBe(true)

    // 2. Async commitChatForgetSweep hitting ONLY matchedExchangeIds -> must cascade to candidate referencing that message
    const mSeed = addHumanTurn(db, sessionId, 'Unrelated seed for forget revision', now - 3 * hourMs)
    const mAsync = addHumanTurn(db, sessionId, 'Async exchange only turn', now - 2 * hourMs)
    const asyncCandId = insertCandidate(db, {
      topicKey: 'topic:async-exchange-cand',
      title: 'Async Candidate',
      evidenceMessageIds: [mAsync.id],
      mergedTopicHashes: [hashChatTopicKey('alias:async-cand')],
    })
    commitMemoryEdits(db, [
      { op: 'add', bucket: 'memory', category: 'ongoing_fact', content: 'Dummy guard seed', sourceMessageIds: [mSeed.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 30 * 60_000, redact: (t) => t, author: { kind: 'dream' } })
    forgetMemoryItem(db, readMemory(db).items[0]!.id, now - 20 * 60_000)

    const sweepRes = commitChatForgetSweep(db, {
      expectedForgetRevision: memoryRevision(db),
      matchedWatchIds: [],
      matchedCandidateIds: [],
      matchedExchangeIds: [mAsync.id],
      checkedWatchIds: [],
      checkedCandidateIds: [asyncCandId],
      checkedExchanges: true,
      forgetEventAtMs: now - 20 * 60_000,
      now: now - 10 * 60_000,
    })
    expect(sweepRes).toEqual({ status: 'applied', privacyChanged: true })
    const asyncRow = db.prepare('SELECT status, topic_key, merged_topic_hashes_json FROM chat_interest_candidates WHERE id = ?')
      .get(asyncCandId) as { status: string; topic_key: string; merged_topic_hashes_json: string }
    expect(asyncRow.status).toBe('suppressed')
    expect(asyncRow.topic_key).toMatch(/^suppressed:[0-9a-f-]{36}$/)
    expect(asyncRow.merged_topic_hashes_json).toBe('[]')
    expect(hasForgetSuppression(db, 'topic:async-exchange-cand')).toBe(true)
    expect(hasForgetSuppression(db, 'alias:async-cand')).toBe(true)
  })

  it('Stage 3 P0 #2: preserves raw invalid memoryOp / memoryTargets / mergeIntoCandidateId per item without silent downgrade or ID truncation, and flags mergeIntoCandidateId on Fast Radar', () => {
    const baseUpsert = {
      topicKey: 'topic:rust-async',
      title: 'Rust Async',
      anchor: 'Track updates',
      entityKind: 'topic',
      entityId: null,
      publicSearchQuery: null,
      basis: 'independent_recurring_interest',
      shouldSaveInterestMemory: true,
      memoryFact: 'Interested in Rust async ecosystem',
      shouldTrackPublicWatch: false,
      evidenceMessageIds: ['m1'],
    }

    // Truly omitted memoryOp defaults to 'add', omitted mergeIntoCandidateId is undefined
    const omitted = chatDreamCandidateUpsertSchema.parse(baseUpsert)
    expect(omitted.memoryOp).toBe('add')
    expect(omitted.memoryOpInvalid).toBeUndefined()
    expect(omitted.mergeIntoCandidateId).toBeUndefined()
    expect(omitted.mergeIntoCandidateIdInvalid).toBeUndefined()

    // Invalid memoryOp values MUST NOT downgrade to 'add'
    for (const badOp of [null, '', 'qualify', 'upsert', 123]) {
      const parsed = chatDreamCandidateUpsertSchema.parse({ ...baseUpsert, memoryOp: badOp })
      expect(parsed.memoryOp).toBeUndefined()
      expect(parsed.memoryOpInvalid).toBe(true)
      expect(parsed.rawMemoryOp).toBe(badOp)
    }

    // Invalid mergeIntoCandidateId values MUST NOT collapse to valid undefined
    for (const badId of ['', '   ', null, 123]) {
      const parsed = chatDreamCandidateUpsertSchema.parse({ ...baseUpsert, mergeIntoCandidateId: badId })
      expect(parsed.mergeIntoCandidateId).toBeUndefined()
      expect(parsed.mergeIntoCandidateIdInvalid).toBe(true)
      expect(parsed.rawMergeIntoCandidateId).toBe(badId)
    }

    // Invalid memoryTargets MUST NOT collapse to undefined
    for (const badTargets of [null, '', [], [''], [123], ['a', 'b', 'c', 'd', 'e']]) {
      const parsed = chatDreamCandidateUpsertSchema.parse({
        ...baseUpsert,
        memoryOp: 'replace',
        memoryTargets: badTargets,
      })
      expect(parsed.memoryTargets).toBeUndefined()
      expect(parsed.memoryTargetsInvalid).toBe(true)
      expect(parsed.rawMemoryTargets).toEqual(badTargets)
    }

    // Valid long identity fields are NEVER truncated
    const longId = `cand-${'a'.repeat(180)}`
    const longHandle = `h-${'b'.repeat(180)}`
    const validParsed = chatRadarDreamReplySchema.parse({
      candidateUpserts: [{
        ...baseUpsert,
        memoryOp: 'reinforce',
        memoryTargets: [longHandle],
        mergeIntoCandidateId: longId,
        mergeIntoWatchId: `watch-${'c'.repeat(180)}`,
      }],
      resolutions: [],
    })
    expect(validParsed.candidateUpserts[0]!.memoryOp).toBe('reinforce')
    expect(validParsed.candidateUpserts[0]!.memoryOpInvalid).toBeUndefined()
    expect(validParsed.candidateUpserts[0]!.memoryTargets).toEqual([longHandle])
    expect(validParsed.candidateUpserts[0]!.mergeIntoCandidateId).toBe(longId)
    expect(validParsed.candidateUpserts[0]!.mergeIntoWatchId).toBe(`watch-${'c'.repeat(180)}`)

    // Fast Radar schema detects unexpected mergeIntoCandidateId instead of stripping it
    const fastWithMerge = chatFastExtractSchema.parse({
      watches: [{
        topicKey: 'repo:tokio-rs/tokio',
        title: 'tokio',
        anchor: 'Track tokio releases',
        entityKind: 'repo',
        publicSearchQuery: 'tokio-rs/tokio',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: ['m1'],
        mergeIntoCandidateId: 'cand-123',
      }],
      resolutions: [],
    })
    expect(fastWithMerge.watches[0]!.mergeIntoCandidateIdInvalid).toBe(true)
    expect(fastWithMerge.watches[0]!.rawMergeIntoCandidateId).toBe('cand-123')

    const fastClean = chatFastExtractSchema.parse({
      watches: [{
        topicKey: 'repo:tokio-rs/tokio',
        title: 'tokio',
        anchor: 'Track tokio releases',
        entityKind: 'repo',
        publicSearchQuery: 'tokio-rs/tokio',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: ['m1'],
      }],
      resolutions: [],
    })
    expect(fastClean.watches[0]!.mergeIntoCandidateIdInvalid).toBeUndefined()
  })

  it('builds Radar Dream payload with visible candidateId/status and activeMemory handle/bucket, and explains them in chatDreamPrompt', () => {
    const dir = tempDir('hch-dream-payload-')
    using db = openDatabase(':memory:')
    const vault = createReadyVault(dir)
    const sessionId = initializePrimary(db, now - dayMs)
    const msg = addHumanTurn(db, sessionId, 'Follow Rust async and my preference', now - hourMs)

    commitMemoryEdits(db, [
      { op: 'add', bucket: 'user', category: 'preference', content: 'Prefer concise Rust benchmarks', sourceMessageIds: [msg.id] },
    ], { snapshotRevision: memoryRevision(db), now: now - 30 * 60_000, redact: (t) => t, author: { kind: 'dream' } })

    const candId = insertCandidate(db, {
      topicKey: 'topic:rust-async',
      status: 'promoted_memory',
      evidenceMessageIds: [msg.id],
    })
    const visible = listVisibleChatCandidatesForDream(db, now)
    const activeMem = readMemory(db).items

    const payload = buildChatRadarDreamPayload({
      deps: { vault, now: () => now, shutdown: new AbortController().signal, channel: { async infer() { return '{}' } } },
      semanticDate: '2026-12-18',
      nonEmptyGroups: [{
        sessionId,
        title: null,
        cwd: null,
        fromSeq: 0,
        toSeq: msg.seq,
        messages: [{
          id: msg.id,
          seq: msg.seq,
          createdAtMs: now - hourMs,
          date: '2026-12-18',
          episodeKey: `${sessionId}:2026-12-18:0`,
          human: msg.text,
          precedingAssistant: '',
          replyAssistant: '',
        }],
      }],
      visibleCandidates: visible,
      existingWatches: [],
      activeMemory: activeMem,
      recentDismissals: [],
    })

    expect(payload.activeCandidates).toEqual([
      expect.objectContaining({
        candidateId: candId,
        topicKey: 'topic:rust-async',
        status: 'promoted_memory',
        episodeCount: 1,
      }),
    ])
    expect(payload.activeMemory).toEqual([
      expect.objectContaining({
        handle: activeMem[0]!.handle,
        bucket: 'user',
        category: 'preference',
        content: 'Prefer concise Rust benchmarks',
      }),
    ])
    expect(chatDreamPrompt).toContain('mergeIntoCandidateId')
    expect(chatDreamPrompt).toContain('"memoryOp":"add|replace|reinforce"')
    expect(chatDreamPrompt).toContain('memoryTargets')
    expect(chatDreamPrompt).not.toContain('"qualify"')
  })
})

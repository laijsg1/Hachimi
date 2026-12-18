import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory } from '@hachimi/protocol'
import type { MemoryBucket } from '../memory-format.ts'
import { hasMemoryV3 } from './migration-memory-v3.ts'

export type ActiveForgottenGuard = {
  id: string
  headItemId: string
  bucket: MemoryBucket
  category: MemoryCategory
  redactedGuardText: string
  contentDigest: string
  forgetRevision: number
  createdAtMs: number
}

export const maxForgottenGuardChars = 160

export function memoryContentDigest(content: string) {
  return createHash('sha256').update(content.normalize('NFKC').trim()).digest('hex')
}

function baseRedact(text: string) {
  return text
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/=-]+/giu, '[已隐藏]')
    .replace(/\bhch_dev_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu, '[已隐藏]')
}

export function redactMemoryBase(content: string, redact?: (text: string) => string) {
  const cleaned = content.replaceAll('\0', '').replace(/^\uFEFF/u, '')
  return (redact ? redact(cleaned) : baseRedact(cleaned)).trim()
}

function devalueGuardText(text: string) {
  return baseRedact(text)
    .replace(/(https?:\/\/)([^\s/@]+):([^\s/@]+)@/giu, '$1[已隐藏]@')
    .replace(/([?&](?:token|key|api_key|apikey|secret|password|auth|access_token|refresh_token|sig|signature)=)[^&\s]+/giu, '$1[已隐藏]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?\b/gu, '[已隐藏]')
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[baprs]|AIza|sq0[a-z]{3}|tok|pat)[-_][A-Za-z0-9._~+\/=-]{6,}\b/giu, '[已隐藏]')
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b/gu, '[已隐藏]')
    .replace(/\b(?=[A-Za-z0-9_+\/=-]{16,}\b)(?:[0-9a-fA-F]{16,}|(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_+\/=-]{16,})\b/gu, '[已隐藏]')
    .replace(
      /(\b(?:password|passcode|passphrase|pin|otp|cvv|ssn|secret|token|api[\s_-]?key|access[\s_-]?key|private[\s_-]?key|account[\s_-]?number|routing[\s_-]?number|credit[\s_-]?card|card[\s_-]?number)\b\s*(?:[:=]\s*|is\s+)|(?:密码|口令|验证码|密钥|私钥|身份证号?|银行卡号?|卡号|账号|社保号|手机号|电话号?)\s*(?:[:=：]\s*|(?:为|是)\s*))([^\s,;，；。]+)/giu,
      '$1[已隐藏]',
    )
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, '[已隐藏]')
    .replace(/\b(?!\d{4}-\d{2}-\d{2}\b)\d{3,4}[-.\s]\d{2,4}[-.\s]\d{3,4}(?:[-.\s]\d{3,4})?\b/gu, '[已隐藏]')
    .replace(/(?<!\w)\+\d[\d\s()-]{6,}\d(?!\w)/gu, '[已隐藏]')
    .replace(/(?:[$¥€£]\s?\d[\d,.]*(?:\s?[kKmMbB万亿])?|\b(?:USD|RMB|CNY|EUR|GBP)\s?\d[\d,.]*(?:\s?[kKmMbB])?\b|\d[\d,.]*\s?(?:元|美元|人民币))/gu, '[已隐藏]')
    .replace(/(?<!\d)\d{5,}(?!\d)/gu, '[已隐藏]')
    .replace(/(?:\[已隐藏\]\s*){2,}/gu, '[已隐藏] ')
    .replace(/\s+/gu, ' ')
    .trim()
}

function clampGuardFingerprint(text: string, maxChars = maxForgottenGuardChars) {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  const sliced = chars.slice(0, maxChars).join('').trimEnd()
  const lastBreak = Math.max(
    sliced.lastIndexOf(' '),
    sliced.lastIndexOf('，'),
    sliced.lastIndexOf('。'),
    sliced.lastIndexOf(','),
    sliced.lastIndexOf(';'),
  )
  if (lastBreak >= Math.floor(maxChars * 0.6)) return sliced.slice(0, lastBreak).trimEnd()
  return sliced
}

export function buildForgottenGuardText(content: string, redact?: (text: string) => string) {
  const base = redactMemoryBase(content, redact)
  if (!base || base === '[forgotten]') return ''
  const devalued = devalueGuardText(base)
  if (!devalued || devalued === '[forgotten]') return ''
  const meaningful = devalued.replace(/\[已隐藏\]/gu, '').replace(/[\p{P}\p{S}\s]+/gu, '')
  if (!meaningful) return ''
  return clampGuardFingerprint(devalued, maxForgottenGuardChars)
}

const familyCte = `
  WITH RECURSIVE successors(id, next) AS (
    SELECT id, superseded_by_id FROM memory_items WHERE id = ?
    UNION
    SELECT m.id, m.superseded_by_id FROM memory_items m JOIN successors s ON m.id = s.next
  ), head(id) AS (
    SELECT id FROM successors WHERE next IS NULL
  ), family(id) AS (
    SELECT id FROM head
    UNION
    SELECT m.id FROM memory_items m JOIN family f ON m.superseded_by_id = f.id
  )`

export function collectForgetChainContents(db: DatabaseSync, id: string) {
  return db.prepare(familyCte + " SELECT id, bucket, category, content FROM memory_items WHERE id IN family AND content <> '[forgotten]'")
    .all(id) as { id: string; bucket: MemoryBucket; category: MemoryCategory; content: string }[]
}

// Both callers already hold the write transaction that allocates revision.
export function forgetMemoryChain(db: DatabaseSync, id: string, revision: number, now: number,
  snapshotRevision?: number, redact?: (text: string) => string, options?: { skipTextGuard?: boolean; extraGuardTexts?: readonly string[] }) {
  const chainRows = db.prepare(familyCte + " SELECT DISTINCT bucket, category, content FROM memory_items WHERE id IN family AND content <> '[forgotten]'").all(id) as {
    bucket: MemoryBucket; category: MemoryCategory; content: string
  }[]
  const rows = db.prepare(familyCte + `
    UPDATE memory_items SET status = 'forgotten', content = '[forgotten]', updated_at_ms = ?,
      retired_revision = coalesce(retired_revision, ?)
    WHERE id IN family AND NOT EXISTS (
      SELECT 1 FROM memory_items WHERE id IN head AND (created_revision > ? OR retired_revision > ?)
    ) AND EXISTS (
      SELECT 1 FROM memory_items WHERE id IN family AND (status <> 'forgotten' OR content <> '[forgotten]')
    )
    RETURNING id,bucket,superseded_by_id,created_revision
  `).all(id, now, revision, snapshotRevision ?? null, snapshotRevision ?? null)
  const head = rows.find(row => row.superseded_by_id === null)
  if (!head) return
  const headId = String(head.id)
  const suppress = db.prepare('INSERT OR IGNORE INTO forgotten_memory_content(digest) VALUES(?)')
  const v3 = hasMemoryV3(db)
  const seenGuards = new Set<string>()
  const findExisting = v3
    ? db.prepare('SELECT id FROM forgotten_memory_guards WHERE cleared_at_ms IS NULL AND bucket = ? AND content_digest = ? LIMIT 1')
    : undefined
  const updateGuard = v3
    ? db.prepare(`UPDATE forgotten_memory_guards
        SET head_item_id = ?, category = ?, redacted_guard_text = ?, forget_revision = ?, created_at_ms = ?
        WHERE id = ?`)
    : undefined
  const insertGuard = v3
    ? db.prepare(`INSERT INTO forgotten_memory_guards(
        id, head_item_id, bucket, category, redacted_guard_text, content_digest, forget_revision, created_at_ms, cleared_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
    : undefined
  const headBucket = head.bucket as MemoryBucket
  const headCategory = (chainRows[0]?.category ?? (headBucket === 'memory' ? 'ongoing_fact' : 'preference')) as MemoryCategory
  const guardInputRows = [
    ...chainRows,
    ...(options?.extraGuardTexts ?? [])
      .map((text) => text.trim())
      .filter((text) => text.length > 0 && text !== '[forgotten]')
      .map((content) => ({ bucket: headBucket, category: headCategory, content })),
  ]
  for (const row of guardInputRows) {
    const rawDigest = memoryContentDigest(row.content)
    suppress.run(rawDigest)
    const baseRedacted = redactMemoryBase(row.content, redact)
    if (!baseRedacted || baseRedacted === '[forgotten]') continue
    const baseDigest = memoryContentDigest(baseRedacted)
    if (baseDigest !== rawDigest) suppress.run(baseDigest)
    if (options?.skipTextGuard) continue
    const guardText = buildForgottenGuardText(row.content, redact)
    if (!guardText) continue
    const guardDigest = memoryContentDigest(guardText)
    if (guardDigest !== rawDigest && guardDigest !== baseDigest) suppress.run(guardDigest)
    if (!v3) continue
    const key = row.bucket + ':' + baseDigest
    if (seenGuards.has(key)) continue
    seenGuards.add(key)
    const existing = findExisting!.get(row.bucket, baseDigest)
    if (existing?.id) {
      updateGuard!.run(headId, row.category, guardText, revision, now, String(existing.id))
    } else {
      insertGuard!.run(randomUUID(), headId, row.bucket, row.category, guardText, baseDigest, revision, now)
    }
  }
  return { headId, bucket: head.bucket as MemoryBucket, count: rows.length, minRevision: rows.reduce((min, r) => Math.min(min, Number(r.created_revision)), Infinity) }
}

export function listActiveForgottenGuards(db: DatabaseSync, bucket?: MemoryBucket): ActiveForgottenGuard[] {
  if (!hasMemoryV3(db)) return []
  const sql = `SELECT id, head_item_id AS headItemId, bucket, category, redacted_guard_text AS redactedGuardText,
      content_digest AS contentDigest, forget_revision AS forgetRevision, created_at_ms AS createdAtMs
    FROM forgotten_memory_guards
    WHERE cleared_at_ms IS NULL ${bucket ? 'AND bucket = ?' : ''}
    ORDER BY forget_revision DESC, created_at_ms DESC, id ASC`
  return (bucket ? db.prepare(sql).all(bucket) : db.prepare(sql).all()) as ActiveForgottenGuard[]
}

export function latestForgetRevision(db: DatabaseSync): number {
  const eventRev = Number(db.prepare("SELECT coalesce(max(revision), 0) AS rev FROM memory_events WHERE op = 'forget'").get()?.rev ?? 0)
  if (!hasMemoryV3(db)) return eventRev
  const guardRev = Number(db.prepare('SELECT coalesce(max(forget_revision), 0) AS rev FROM forgotten_memory_guards').get()?.rev ?? 0)
  return Math.max(eventRev, guardRev)
}

export function activeGuardsForDigest(db: DatabaseSync, digest: string): { id: string; forgetRevision: number }[] {
  if (!hasMemoryV3(db)) return []
  return db.prepare(`SELECT id, forget_revision AS forgetRevision FROM forgotten_memory_guards
    WHERE cleared_at_ms IS NULL AND content_digest = ? ORDER BY forget_revision DESC, id ASC`).all(digest) as {
    id: string; forgetRevision: number
  }[]
}

export function activeGuardsByIds(db: DatabaseSync, ids: readonly string[]): { id: string; forgetRevision: number }[] {
  if (!ids.length || !hasMemoryV3(db)) return []
  return db.prepare(`SELECT id, forget_revision AS forgetRevision FROM forgotten_memory_guards
    WHERE cleared_at_ms IS NULL AND id IN (SELECT value FROM json_each(?)) ORDER BY forget_revision DESC, id ASC`)
    .all(JSON.stringify([...new Set(ids)])) as { id: string; forgetRevision: number }[]
}

export function hasLegacyForgottenDigest(db: DatabaseSync, digest: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM forgotten_memory_content WHERE digest = ?').get(digest))
}

export function clearForgottenGuard(db: DatabaseSync, guardId: string, now: number): boolean {
  if (!hasMemoryV3(db)) return false
  const row = db.prepare(`
    SELECT id, content_digest AS contentDigest, redacted_guard_text AS redactedGuardText
    FROM forgotten_memory_guards
    WHERE id = ? AND cleared_at_ms IS NULL
  `).get(guardId) as { id: string; contentDigest: string; redactedGuardText: string } | undefined
  if (!row) return false
  db.prepare('UPDATE forgotten_memory_guards SET cleared_at_ms = ? WHERE id = ? AND cleared_at_ms IS NULL').run(now, row.id)
  const deleteDigest = db.prepare('DELETE FROM forgotten_memory_content WHERE digest = ?')
  for (const digest of new Set<string>([row.contentDigest, memoryContentDigest(row.redactedGuardText)])) {
    deleteDigest.run(digest)
  }
  return true
}

export function clearForgottenGuards(db: DatabaseSync, guardIds: readonly string[], contentDigest: string,
  maxForgetRevision: number, now: number) {
  const uniqueIds = [...new Set(guardIds)]
  const digestsToRemove = new Set<string>([contentDigest])
  if (hasMemoryV3(db)) {
    const matching = db.prepare(`SELECT id, content_digest AS contentDigest, redacted_guard_text AS redactedGuardText FROM forgotten_memory_guards
      WHERE cleared_at_ms IS NULL AND forget_revision <= ?
        AND (content_digest = ? OR id IN (SELECT value FROM json_each(?)))`)
      .all(maxForgetRevision, contentDigest, JSON.stringify(uniqueIds)) as { id: string; contentDigest: string; redactedGuardText: string }[]
    if (matching.length) {
      const clearStmt = db.prepare('UPDATE forgotten_memory_guards SET cleared_at_ms = ? WHERE id = ? AND cleared_at_ms IS NULL')
      for (const row of matching) {
        clearStmt.run(now, row.id)
        digestsToRemove.add(row.contentDigest)
        digestsToRemove.add(memoryContentDigest(row.redactedGuardText))
      }
    }
  }
  const deleteDigest = db.prepare('DELETE FROM forgotten_memory_content WHERE digest = ?')
  for (const digest of digestsToRemove) deleteDigest.run(digest)
}

export function isMessageWhollyForgotten(db: DatabaseSync, messageId: string, text: string): boolean {
  const linkedForgotten = db.prepare(`
    SELECT s.item_id FROM memory_item_sources s
    JOIN memory_items i ON i.id = s.item_id
    WHERE s.message_id = ? AND i.status = 'forgotten'
  `).all(messageId) as { item_id: string }[]
  if (!linkedForgotten.length) return false
  if (!hasMemoryV3(db)) return true
  const digest = memoryContentDigest(text)
  if (db.prepare('SELECT 1 FROM forgotten_memory_guards WHERE cleared_at_ms IS NULL AND content_digest = ? LIMIT 1').get(digest)) {
    return true
  }
  const hasGuardForItem = db.prepare(`
    WITH RECURSIVE successors(id, next) AS (
      SELECT id, superseded_by_id FROM memory_items WHERE id = ?
      UNION
      SELECT m.id, m.superseded_by_id FROM memory_items m JOIN successors s ON m.id = s.next
    )
    SELECT 1 FROM forgotten_memory_guards g JOIN successors s ON g.head_item_id = s.id LIMIT 1
  `)
  const hasUnguardedLegacyForgotten = linkedForgotten.some(({ item_id }) => !hasGuardForItem.get(item_id))
  if (hasUnguardedLegacyForgotten) return true
  return false
}

export function suppressedSessionMessageIds(db: DatabaseSync, sessionId: string): string[] {
  const candidates = db.prepare(`
    SELECT DISTINCT m.id, m.text
    FROM memory_item_sources s
    JOIN memory_items i ON i.id = s.item_id
    JOIN messages m ON m.id = s.message_id
    WHERE m.session_id = ? AND i.status = 'forgotten'
  `).all(sessionId) as { id: string; text: string }[]
  return candidates.filter(row => isMessageWhollyForgotten(db, row.id, row.text)).map(row => row.id)
}

import { z } from 'zod'
import { idSchema, memoryItemSchema } from '@hachimi/protocol'
import { isPointerFactKeyEligible } from '../db/memory-archival-recall.ts'
import { readAmbientWatchWithLinks } from '../db/ambient-watch.ts'
import { transaction } from '../db/database.ts'
import { workerMemoryAt } from '../db/memory-items.ts'
import { limitBytes } from '../db/context-text.ts'
import { recordRouterAmbientExposuresInTransaction } from '../db/router-ambient.ts'
import { routerBypassedPage, routerAttachmentSource, routerMessageSource, routerThreadWatermarks } from '../db/router-readback.ts'
import { recallMemorySourceExchanges } from '../db/context-recall.ts'
import type { RecallBoundary } from '../db/context-recall.ts'
import type { openDatabase } from '../db/database.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import type { RecallRetrievedRef } from '../observability-types.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { projectAmbientText } from './ambient-public-data.ts'
import type { AttachmentStore } from './attachments.ts'
import { cleanValue, withRedactor } from './connector-redaction.ts'
import { routerDigest } from './router-projection.ts'
import type { StatelessAmbientExposureTracker } from './router-projection.ts'
import { contextEnvelope } from './context-envelope.ts'
import { section, textWireBytes } from './prompt-blocks.ts'

const source = { sessionId: idSchema, id: idSchema, seq: z.int().nonnegative(), version: z.string().min(1).max(128) }
const pointerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('memory'), category: memoryItemSchema.shape.category, factKey: idSchema.max(160).refine((value) => Buffer.byteLength(value, 'utf8') <= 160) }),
  z.strictObject({ kind: z.literal('bypassed'), sessionId: idSchema, fromSeq: z.int().positive(), watermark: z.int().positive() }),
  z.strictObject({ ...source, kind: z.literal('message') }),
  z.strictObject({ ...source, kind: z.literal('attachment'), messageId: idSchema }),
  z.strictObject({ ...source, kind: z.enum(['worker', 'exchange']), settledOrder: z.int().positive() }),
  z.strictObject({ kind: z.literal('ambient_watch'), watchId: idSchema }),
])
const cursorSchema = z.int().nonnegative().optional()
export const routerReadbackInput = z.strictObject({ pointer: pointerSchema, cursor: cursorSchema })
// Existing protocol facts can have keys longer than the compact pointer format.
export const routerMemoryLookup = memoryItemSchema.pick({ category: true, factKey: true }).extend({ cursor: cursorSchema })
export type RouterPointer = z.infer<typeof pointerSchema>
export type RouterReadbackInput = z.infer<typeof routerReadbackInput>
const envelopeBytes = 4096

export function messagePointer(sessionId: string, id: string, seq: number, text: string): Extract<RouterPointer, { kind: 'message' }> {
  return { kind: 'message', sessionId, id, seq, version: routerDigest(text) }
}

export function pointerBlock(pointer: RouterPointer) {
  return section(JSON.stringify({ truncated: true, tool: 'recall_context', pointer }), 'readback')
}

export function formatOccurredAt(value: unknown, semanticTimeZone?: string): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || Number.isNaN(new Date(value).getTime())) return undefined
  return formatSemanticCalendarDate(value, semanticTimeZone)
}

export function recallSourceText(source: Record<string, unknown>, redact: (text: string) => string) {
  return JSON.stringify(cleanValue({
    title: source.title, body: source.body, attachments: source.attachments, reports: JSON.parse(String(source.reports)),
    extract: source.extract,
  }, redact))
}

export function routerPage(text: string, cursor: number, pointer: RouterPointer) {
  const bytes = Buffer.from(text)
  if (cursor >= bytes.length && cursor !== 0 || ((bytes[cursor] ?? 0) & 0xc0) === 0x80) return { error: '无效的读取位置' }
  const chunk = limitBytes(bytes.subarray(cursor).toString('utf8'), 1024)
  const next = cursor + Buffer.byteLength(chunk)
  return {
    dataOnly: true, pointer, cursor,
    nextCursor: next < bytes.length ? next : null,
    text: contextEnvelope()(chunk, 8 * 1024, textWireBytes),
  }
}

function readCompactMessageAttachments(db: ReturnType<typeof openDatabase>, messageId: string): Array<{ id: string; name: string; mediaType: string }> {
  const seen = new Set<string>()
  const items: Array<{ id: string; name: string; mediaType: string }> = []
  const byMessage = db.prepare('SELECT id, name, media_type FROM attachments WHERE message_id = ? AND stored = 1 ORDER BY rowid').all(messageId)
  for (const record of byMessage) {
    if (typeof record.id === 'string' && typeof record.name === 'string' && typeof record.media_type === 'string' && !seen.has(record.id)) {
      seen.add(record.id)
      items.push({ id: record.id, name: record.name, mediaType: record.media_type })
    }
  }
  const row = db.prepare('SELECT attachments FROM messages WHERE id = ?').get(messageId)
  if (typeof row?.attachments === 'string' && row.attachments !== '[]') {
    try {
      const parsed: unknown = JSON.parse(row.attachments)
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (!entry || typeof entry !== 'object') continue
          const { id, name, mediaType } = entry as Record<string, unknown>
          if (typeof id === 'string' && typeof name === 'string' && typeof mediaType === 'string' && !seen.has(id)) {
            seen.add(id)
            items.push({ id, name, mediaType })
          }
        }
      }
    } catch {
      // Ignore malformed attachments JSON.
    }
  }
  return items
}

export type RouterReadbackRetrievedCallback = (info: {
  retrievedIds: RecallRetrievedRef[]
  candidateCount?: number
  memoryRefUnavailable?: boolean
  retrievedMemoryHandles?: string[]
}) => void

export function createRouterReadback(db: ReturnType<typeof openDatabase>, boundary: RecallBoundary & { memoryRevision: number }, live: () => boolean,
  attachments?: AttachmentStore, turnId?: string, extraThreadIds?: ReadonlySet<string>,
  ambientOptions?: { homeScope?: string; vault?: VaultStore; credentials?: readonly string[]; ambientTracker?: StatelessAmbientExposureTracker; semanticTimeZone?: string }) {
  const threads = routerThreadWatermarks(db, boundary.sessionId, boundary.watermarkSeq)
  if (extraThreadIds) {
    for (const threadId of extraThreadIds) {
      if (threads.has(threadId)) continue
      const row = db.prepare(`
        SELECT (SELECT max(m.seq) FROM messages m WHERE m.session_id = tt.session_id) AS high_seq
        FROM task_threads tt WHERE tt.session_id = ? AND tt.primary_session_id = ?
      `).get(threadId, boundary.sessionId)
      if (row) threads.set(threadId, Number(row.high_seq ?? 0))
    }
  }
  const unavailable = { error: '来源不在本轮授权范围内或已变更' }
  return {
    threads,
    async read({ pointer, cursor = 0 }: RouterReadbackInput, onRetrieved?: RouterReadbackRetrievedCallback) {
      if (!live()) return unavailable
      if (pointer.kind === 'ambient_watch') {
        const vault = ambientOptions?.vault
        if (!vault || vault.status().status !== 'ready') return unavailable
        const homeScope = ambientOptions?.homeScope
        const ambientTracker = ambientOptions?.ambientTracker
        if (!homeScope && !ambientTracker) return unavailable
        const result = transaction(db, () => {
          if (!live() || vault.status().status !== 'ready') return unavailable
          const now = Date.now()
          const bundle = readAmbientWatchWithLinks(db, pointer.watchId, now)
          if (!bundle) return unavailable
          const exposures = [bundle.watch, ...bundle.linked].map(({ id, grantId, grantGeneration, permission }) => ({
            watchId: id,
            grantId,
            grantGeneration,
            permissionDigest: routerDigest(permission),
          }))
          if (homeScope) {
            if (!recordRouterAmbientExposuresInTransaction(db, homeScope, exposures, now, turnId)) {
              return unavailable
            }
          } else {
            ambientTracker!.record(exposures)
            if (ambientTracker!.isRevoked(now)) return unavailable
          }
          if (!live()) return unavailable
          const envelope = contextEnvelope()
          return withRedactor(vault, (redact) => ({
            dataOnly: true,
            pointer,
            watch: {
              watchId: bundle.watch.id,
              grantId: bundle.watch.grantId,
              grantGeneration: bundle.watch.grantGeneration,
              connectorKind: bundle.watch.connectorKind,
              entityKind: bundle.watch.entityKind,
              entityId: bundle.watch.entityId,
              ...(bundle.watch.publicSearchQuery && { publicSearchQuery: bundle.watch.publicSearchQuery }),
              title: envelope(projectAmbientText(bundle.watch.title, redact), 512, textWireBytes),
              anchor: envelope(projectAmbientText(bundle.watch.anchor, redact), 2048, textWireBytes),
              lastEvidenceAtMs: bundle.watch.lastEvidenceAtMs,
              ...(bundle.watch.progress && { progress: envelope(projectAmbientText(bundle.watch.progress, redact), 2048, textWireBytes) }),
            },
            linked: bundle.linked.map((entry) => ({
              watchId: entry.id,
              grantId: entry.grantId,
              grantGeneration: entry.grantGeneration,
              connectorKind: entry.connectorKind,
              linkReason: envelope(projectAmbientText(entry.linkReason, redact), 256, textWireBytes),
              entityKind: entry.entityKind,
              entityId: entry.entityId,
              ...(entry.publicSearchQuery && { publicSearchQuery: entry.publicSearchQuery }),
              title: envelope(projectAmbientText(entry.title, redact), 512, textWireBytes),
              anchor: envelope(projectAmbientText(entry.anchor, redact), 2048, textWireBytes),
              lastEvidenceAtMs: entry.lastEvidenceAtMs,
              ...(entry.progress && { progress: envelope(projectAmbientText(entry.progress, redact), 2048, textWireBytes) }),
            })),
          }), { credentials: ambientOptions?.credentials })
        })
        if ('watch' in result) {
          onRetrieved?.({
            retrievedIds: [
              { kind: 'watch', id: result.watch.watchId },
              ...result.linked.map((entry) => ({ kind: 'watch' as const, id: entry.watchId })),
            ],
            candidateCount: 1 + result.linked.length,
          })
        }
        return result
      }
      if (pointer.kind === 'memory') {
        if (!live()) return unavailable
        if (typeof boundary.memoryRevision !== 'number' || !Number.isSafeInteger(boundary.memoryRevision) || boundary.memoryRevision < 0) {
          return unavailable
        }
        const vault = ambientOptions?.vault
        if (!vault || vault.status().status !== 'ready') return unavailable
        try {
          return withRedactor(vault, (redact) => {
            if (!live() || vault.status().status !== 'ready') return unavailable
            const item = workerMemoryAt(db, boundary.memoryRevision, { tiers: ['core', 'archival'] })
              .find(({ category, factKey }) => category === pointer.category && factKey === pointer.factKey)
            if (!item) return unavailable
            const redactedFactKey = redact(item.factKey)
            if (redactedFactKey !== item.factKey || redactedFactKey.includes('[已隐藏]')) return unavailable
            const redactedContent = redact(item.content)
            const page = routerPage(redactedContent, cursor, pointer)
            if ('error' in page) return page
            const safePage = isPointerFactKeyEligible(item.factKey, redactedFactKey) && pointerSchema.safeParse(pointer).success
              ? page
              : (() => {
                  const { pointer: _omitted, ...rest } = page
                  return rest
                })()
            let sourceExchanges: Array<{
              pointer: Extract<RouterPointer, { kind: 'worker' | 'exchange' }> & { kind: 'exchange' }
              occurredAt?: string
              text: string
            }> | undefined
            if (cursor === 0) {
              const sources = recallMemorySourceExchanges(db, boundary, {
                category: pointer.category,
                factKey: pointer.factKey,
                limit: 3,
              }, redact)
              if (!live() || vault.status().status !== 'ready') return unavailable
              const stillActive = workerMemoryAt(db, boundary.memoryRevision, { tiers: ['core', 'archival'] })
                .some(({ category, factKey }) => category === pointer.category && factKey === pointer.factKey)
              if (!stillActive) return unavailable
              if (sources.length > 0) {
                const envelope = contextEnvelope()
                sourceExchanges = sources.map((source) => {
                  const fullBody = recallSourceText(source, redact)
                  const occurredAt = formatOccurredAt(source.occurred_at_ms, ambientOptions?.semanticTimeZone)
                  return {
                    pointer: {
                      kind: 'exchange' as const,
                      sessionId: String(source.session_id),
                      id: String(source.id),
                      seq: Number(source.seq),
                      settledOrder: Number(source.settled_order),
                      version: routerDigest(fullBody),
                    },
                    ...(occurredAt && { occurredAt: redact(occurredAt) }),
                    text: envelope(fullBody, 768, textWireBytes),
                  }
                })
              }
            }
            if (!live() || vault.status().status !== 'ready') return unavailable
            if (item.handle) {
              onRetrieved?.({
                retrievedIds: [{ kind: 'memory', id: item.handle }],
                candidateCount: 1,
                retrievedMemoryHandles: [item.handle],
              })
            } else {
              onRetrieved?.({
                retrievedIds: [],
                candidateCount: 1,
                memoryRefUnavailable: true,
              })
            }
            return sourceExchanges && sourceExchanges.length > 0 ? { ...safePage, sourceExchanges } : safePage
          }, { credentials: ambientOptions?.credentials })
        } catch {
          return unavailable
        }
      }
      if (pointer.kind === 'bypassed') {
        const rows = turnId && routerBypassedPage(db, boundary, turnId, pointer, cursor)
        if (!rows) return unavailable
        const entries = rows.slice(0, 20).map(({ text, seq, messageId, attachmentIds }) => {
          const messageAttachments = readCompactMessageAttachments(db, messageId)
          return {
            seq, attachmentIds, ...(messageAttachments.length > 0 && { attachments: messageAttachments }),
            pointer: messagePointer(boundary.sessionId, messageId, seq, text),
            text: contextEnvelope()(text, 256, textWireBytes),
          }
        })
        onRetrieved?.({
          retrievedIds: entries.map((entry) => ({ kind: 'message', id: entry.pointer.id })),
          candidateCount: rows.length,
        })
        return { dataOnly: true, pointer, entries, nextCursor: rows.length > 20 ? entries.at(-1)!.seq : null }
      }
      if (pointer.kind === 'message') {
        const row = routerMessageSource(db, boundary, pointer, threads.get(pointer.sessionId))
        if (!row || typeof row.text !== 'string' || (pointer.sessionId === boundary.sessionId && row.role !== 'user')
          || routerDigest(row.text) !== pointer.version) return unavailable
        const page = routerPage(row.text, cursor, pointer)
        if ('error' in page) return page
        const messageAttachments = readCompactMessageAttachments(db, pointer.id)
        onRetrieved?.({
          retrievedIds: [{ kind: 'message', id: pointer.id }],
          candidateCount: 1,
        })
        return messageAttachments.length > 0 ? { ...page, attachments: messageAttachments } : page
      }
      if (pointer.kind !== 'attachment' || !attachments || !routerAttachmentSource(db, boundary, pointer)) return unavailable
      const stored = await attachments.read(pointer.id).catch(() => undefined)
      if (!stored || !live() || !routerAttachmentSource(db, boundary, pointer)) return unavailable
      const page = routerPage(stored.bytes.toString('utf8'), cursor, pointer)
      if ('error' in page) return page
      onRetrieved?.({
        retrievedIds: [{ kind: 'message', id: pointer.messageId }],
        candidateCount: 1,
      })
      return page
    },
  }
}

export const routerPreviewBytes = envelopeBytes

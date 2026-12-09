import { z } from 'zod'
import { idSchema, memoryItemSchema } from '@hachimi/protocol'
import { workerMemoryAt } from '../db/memory-items.ts'
import { limitBytes } from '../db/context-text.ts'
import { routerBypassedPage, routerAttachmentSource, routerMessageSource, routerThreadWatermarks } from '../db/router-readback.ts'
import type { RecallBoundary } from '../db/context-recall.ts'
import type { openDatabase } from '../db/database.ts'
import type { AttachmentStore } from './attachments.ts'
import { routerDigest } from './router-projection.ts'
import { contextEnvelope } from './context-envelope.ts'
import { section, textWireBytes } from './prompt-blocks.ts'

const source = { sessionId: idSchema, id: idSchema, seq: z.int().nonnegative(), version: z.string().min(1).max(128) }
const pointerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('memory'), category: memoryItemSchema.shape.category, factKey: idSchema.max(160) }),
  z.strictObject({ kind: z.literal('bypassed'), sessionId: idSchema, fromSeq: z.int().positive(), watermark: z.int().positive() }),
  z.strictObject({ ...source, kind: z.literal('message') }),
  z.strictObject({ ...source, kind: z.literal('attachment'), messageId: idSchema }),
  z.strictObject({ ...source, kind: z.enum(['worker', 'exchange']), settledOrder: z.int().positive() }),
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

export function createRouterReadback(db: ReturnType<typeof openDatabase>, boundary: RecallBoundary & { memoryRevision: number }, live: () => boolean,
  attachments?: AttachmentStore, turnId?: string, extraThreadIds?: ReadonlySet<string>) {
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
    async read({ pointer, cursor = 0 }: RouterReadbackInput) {
      if (!live()) return unavailable
      if (pointer.kind === 'memory') {
        const item = workerMemoryAt(db, boundary.memoryRevision)
          .find(({ category, factKey }) => category === pointer.category && factKey === pointer.factKey)
        return item ? routerPage(item.content, cursor, pointer) : unavailable
      }
      if (pointer.kind === 'bypassed') {
        const rows = turnId && routerBypassedPage(db, boundary, turnId, pointer, cursor)
        if (!rows) return unavailable
        const entries = rows.slice(0, 20).map(({ text, seq, messageId, attachmentIds }) => ({
          seq, attachmentIds, pointer: messagePointer(boundary.sessionId, messageId, seq, text),
          text: contextEnvelope()(text, 256, textWireBytes),
        }))
        return { dataOnly: true, pointer, entries, nextCursor: rows.length > 20 ? entries.at(-1)!.seq : null }
      }
      if (pointer.kind === 'message') {
        const row = routerMessageSource(db, boundary, pointer, threads.get(pointer.sessionId))
        if (!row || typeof row.text !== 'string' || (pointer.sessionId === boundary.sessionId && row.role !== 'user')
          || routerDigest(row.text) !== pointer.version) return unavailable
        return routerPage(row.text, cursor, pointer)
      }
      if (pointer.kind !== 'attachment' || !attachments || !routerAttachmentSource(db, boundary, pointer)) return unavailable
      const stored = await attachments.read(pointer.id).catch(() => undefined)
      if (!stored || !live() || !routerAttachmentSource(db, boundary, pointer)) return unavailable
      return routerPage(stored.bytes.toString('utf8'), cursor, pointer)
    },
  }
}

export const routerPreviewBytes = envelopeBytes

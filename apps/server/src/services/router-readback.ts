import { z } from 'zod'
import { idSchema } from '@hachimi/protocol'
import { limitBytes } from '../db/context-text.ts'
import { routerAttachmentSource, routerMessageSource, routerThreadWatermarks } from '../db/router-readback.ts'
import type { RecallBoundary } from '../db/context-recall.ts'
import type { openDatabase } from '../db/database.ts'
import type { AttachmentStore } from './attachments.ts'
import { routerDigest } from './router-projection.ts'
import { contextEnvelope } from './context-envelope.ts'
import { section, textWireBytes } from './prompt-blocks.ts'

const source = { sessionId: idSchema, id: idSchema, seq: z.int().nonnegative(), version: z.string().min(1).max(128) }
const pointerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...source, kind: z.literal('message') }),
  z.strictObject({ ...source, kind: z.literal('attachment'), messageId: idSchema }),
  z.strictObject({ ...source, kind: z.enum(['worker', 'exchange']), settledOrder: z.int().positive() }),
])
export const routerReadbackInput = z.strictObject({ pointer: pointerSchema, cursor: z.int().min(0).max(8 * 1024 * 1024).optional() })
export type RouterPointer = z.infer<typeof pointerSchema>
export type RouterReadbackInput = z.infer<typeof routerReadbackInput>
const envelopeBytes = 4096

export function messagePointer(sessionId: string, id: string, seq: number, text: string): RouterPointer {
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

export function createRouterReadback(db: ReturnType<typeof openDatabase>, boundary: RecallBoundary, live: () => boolean,
  attachments?: AttachmentStore) {
  const threads = routerThreadWatermarks(db, boundary.sessionId, boundary.watermarkSeq)
  const unavailable = { error: '来源不在本轮授权范围内或已变更' }
  return {
    threads,
    async read({ pointer, cursor = 0 }: RouterReadbackInput) {
      if (!live()) return unavailable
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

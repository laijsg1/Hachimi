import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { attachmentIdsSchema } from '@hachimi/protocol'
import type { Attachment, PrimaryMessageRequest, TurnV2, UploadedAttachment } from '@hachimi/protocol'
import { bindAttachments, unboundUploads } from './attachments.ts'
import { transaction } from './database.ts'
import { findReplyTarget, replyImages } from './message-references.ts'
import { recordReferencedCorrection } from './model-arm-stats.ts'
import { openingText } from './opening-text.ts'
import { appendOpening, findTask, insertTask, storeTurnInput, terminalTask } from './primary-tasks.ts'
import { hasActiveIntentWorkers } from './router-intent-input.ts'
import { readFrozenContext } from './primary-read.ts'
import { insertRouterDecision } from './router-decisions.ts'
import { dispatchInTransaction } from './worker-dispatches.ts'
import { timelineMessageFrom } from './rows.ts'
import { insertTimelineMessage } from './sessions.ts'
import { enqueueMemoryDistillation, memoryRevision } from './memory-items.ts'

export function attachmentLink({ id, name, mediaType, url }: UploadedAttachment): Attachment {
  return { id, name, mediaType, url }
}

export function admitPrimaryMessage(db: DatabaseSync, sessionId: string, request: PrimaryMessageRequest, options: {
  now: number; runEpoch: string; deterministic: boolean; desktop: boolean; maxPromptBytes: number
  desktopEnabled?: boolean; controlCommand?: boolean; verifyIntent?: boolean
}) {
  const { now, runEpoch, deterministic } = options
  const { localId, text = '', attachmentIds = [], replyToMessageId } = request
  const hash = (payload: unknown[]) => createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  const legacyHash = hash([text, attachmentIds])
  const desktopByCommand = /^\/desktop(?:\s|$)/u.test(text)
  const desktopHash = options.desktop || request.desktop === true ? hash([text, attachmentIds, true]) : legacyHash
  const payloadHash = replyToMessageId ? hash(['v2', text, attachmentIds, options.desktop, replyToMessageId])
    : request.desktop === true ? desktopHash : legacyHash
  return transaction(db, () => {
    const old = db.prepare('SELECT * FROM messages WHERE session_id = ? AND local_id = ?').get(sessionId, localId)
    if (old) {
      const message = timelineMessageFrom(db, old)
      const same = (old.reply_to_message_id ?? undefined) === replyToMessageId && (replyToMessageId
        ? old.payload_hash === payloadHash
        : old.payload_hash === null
          ? message.text === text && !attachmentIds.length && (!options.desktop || desktopByCommand)
          : old.payload_hash === payloadHash
            || (desktopByCommand && (old.payload_hash === legacyHash || old.payload_hash === desktopHash)))
      if (!same) return { result: 'conflict' } as const
      const turn = message.turnId ? findTask(db, message.turnId) : undefined
      return { result: 'existing', message, turn: turn ?? null } as const
    }
    if (replyToMessageId && !findReplyTarget(db, sessionId, replyToMessageId)) return { result: 'invalid_reply_target' } as const
    const referenced = replyToMessageId ? replyImages(db, sessionId, replyToMessageId) : []
    const attachments = unboundUploads(db, attachmentIds)
    if (attachments.length !== attachmentIds.length) return { result: 'invalid_attachment' } as const
    const files = [...attachments, ...referenced]
    if (!attachmentIdsSchema.safeParse(files.map(({ id }) => id)).success) return { result: 'prompt_too_large' } as const
    const estimated = Buffer.byteLength(JSON.stringify(text)) + 4096 + files.reduce((total, file) =>
      total + (file.width ? 4 * Math.ceil(file.byteSize / 3) : 2 * file.byteSize) + 1024, 0)
    if (estimated > options.maxPromptBytes) return { result: 'prompt_too_large' } as const

    const turnId = randomUUID()
    const messageId = randomUUID()
    const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
      .get(sessionId)?.seq) + 1
    const parent = insertTask(db, {
      id: turnId, sessionId, userMessageId: messageId, source: 'router', title: '请求',
      inputWatermarkSeq: watermark, memoryRevision: memoryRevision(db), runEpoch, now,
    })
    const message = insertTimelineMessage(db, {
      id: messageId, turnId, sessionId, localId, text, role: 'user', createdAtMs: now, attachments: attachments.map(attachmentLink),
    }, payloadHash, replyToMessageId)
    recordReferencedCorrection(db, sessionId, replyToMessageId, text, watermark, now)
    if (text.trim()) enqueueMemoryDistillation(db, messageId)
    bindAttachments(db, attachmentIds, sessionId, messageId, turnId, now)
    storeTurnInput(db, parent, {
      instruction: text, attachmentIds, desktop: options.desktop, allowDesktop: options.desktopEnabled ?? options.desktop, replyToMessageId,
    })
    const needsIntent = options.controlCommand || Boolean(options.verifyIntent && text.trim() && (
      hasActiveIntentWorkers(db, sessionId) || readFrozenContext(db, parent.id).replyTo?.activeWorker))
    if (needsIntent || (!deterministic && text.trim())) {
      insertRouterDecision(db, parent, !needsIntent, now)
      return { result: 'created', message, turn: parent } as const
    }

    const receipt = appendOpening(db, parent, openingText({ instruction: text, attachmentIds, desktop: options.desktop }), now)
    const worker = dispatchInTransaction(db, parent, 'direct', {
      dispatchKey: 'direct', title: '后台任务', instruction: text, attachmentIds,
    }, now)
    if (!worker) throw new Error('无法入队')
    db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(parent.id)
    const completed = terminalTask(db, parent, 'completed', now, null)
    if (!completed) throw new Error('无法提交收件回执')
    return { result: 'created', message, turn: completed.task, worker, receipt } as const
  })
}

import type { DatabaseSync } from 'node:sqlite'
import { attachmentIdsSchema } from '@hachimi/protocol'
import type { Attachment, PrimaryMessageRequest, UploadedAttachment } from '@hachimi/protocol'
import { unboundUploads } from './attachments.ts'
import { findReplyTarget, replyImages } from './message-references.ts'

export function attachmentLink({ id, name, mediaType, url }: UploadedAttachment): Attachment {
  return { id, name, mediaType, url }
}

export function prepareMessage(db: DatabaseSync, sessionId: string, request: PrimaryMessageRequest, maxPromptBytes: number) {
  const { text = '', attachmentIds = [], replyToMessageId } = request
  if (replyToMessageId && !findReplyTarget(db, sessionId, replyToMessageId)) return { result: 'invalid_reply_target' } as const
  const referenced = replyToMessageId ? replyImages(db, sessionId, replyToMessageId) : []
  const attachments = unboundUploads(db, attachmentIds)
  if (attachments.length !== attachmentIds.length) return { result: 'invalid_attachment' } as const
  const files = [...attachments, ...referenced]
  if (!attachmentIdsSchema.safeParse(files.map(({ id }) => id)).success) return { result: 'prompt_too_large' } as const
  const estimated = Buffer.byteLength(JSON.stringify(text)) + 4096 + files.reduce((total, file) =>
    total + (file.width ? 4 * Math.ceil(file.byteSize / 3) : 2 * file.byteSize) + 1024, 0)
  if (estimated > maxPromptBytes) return { result: 'prompt_too_large' } as const
  return { result: 'valid', attachments: attachments.map(attachmentLink) } as const
}

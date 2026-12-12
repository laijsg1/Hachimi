import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { UploadedAttachment } from '@hachimi/protocol'
import type { PartialReportOwner } from '../db/attachments.ts'
import { claimOrphanAttachments, forgetAttachment, getAttachment, reserveAttachment, storeAttachment } from '../db/attachments.ts'
import type { openDatabase } from '../db/database.ts'
import { attachmentFormat, detectImageDimensions } from './attachment-format.ts'
import { WorkbenchError } from './workbench-error.ts'

const MiB = 1024 * 1024
export const maxUploadBytes = 4 * MiB
export { maxPromptBytes } from '../acp/prompt-wire.ts'
const dayMs = 24 * 60 * 60 * 1000

export function createAttachmentStore(db: ReturnType<typeof openDatabase>, dataDir: string, quota = 500 * MiB) {
  const directory = join(dataDir, 'attachments')
  const reservations = new Set<string>()
  let inflight = 0
  let inflightBytes = 0

  async function persist(name: string, bytes: Buffer, format: Pick<UploadedAttachment, 'mediaType' | 'width' | 'height'>,
    origin: UploadedAttachment['origin'], signal?: AbortSignal, owner?: PartialReportOwner) {
    signal?.throwIfAborted()
    const id = randomUUID()
    const path = join(directory, id)
    const file = {
      id, name, byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      createdAtMs: Date.now(), origin, url: '/api/attachments/' + id, ...format,
    }
    if (!reserveAttachment(db, file, path, quota, owner)) throw new WorkbenchError(507, '附件存储空间不足')
    reservations.add(id)
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await using handle = await open(path, 'wx', 0o600)
      await handle.writeFile(bytes)
      await handle.sync()
      signal?.throwIfAborted()
      storeAttachment(db, id)
      return file
    } catch (error) {
      await rm(path, { force: true })
      forgetAttachment(db, id)
      throw error
    } finally {
      reservations.delete(id)
    }
  }

  return {
    reserveUpload() {
      if (inflight >= 4 || inflightBytes + maxUploadBytes > 16 * MiB) throw new WorkbenchError(429, '同时上传的请求过多')
      inflight += 1
      inflightBytes += maxUploadBytes
      let released = false
      return () => {
        if (released) return
        released = true
        inflight -= 1
        inflightBytes -= maxUploadBytes
      }
    },
    upload(name: string, bytes: Buffer, declared: string, signal?: AbortSignal) {
      if (!name.trim() || name.length > 180 || /[\u0000-\u001f\u007f/\\]/u.test(name)) throw new WorkbenchError(400, '文件名无效')
      return persist(name, bytes, attachmentFormat(bytes, declared), 'upload', signal)
    },
    seal(name: string, bytes: Buffer, mediaType: string, owner?: PartialReportOwner) {
      const { width, height } = detectImageDimensions(bytes, mediaType)
      return persist(name, bytes, { mediaType, width, height }, 'report', undefined, owner)
    },
    async read(id: string) {
      const stored = getAttachment(db, id)
      if (!stored) return
      const bytes = await readFile(stored.path).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
        throw error
      })
      if (!bytes) return
      if (bytes.length !== stored.file.byteSize || createHash('sha256').update(bytes).digest('hex') !== stored.file.sha256) {
        throw new WorkbenchError(500, '封存文件校验失败')
      }
      return { file: stored.file, bytes }
    },
    async sweep(now = Date.now()) {
      let failure: unknown
      for (const { id, path } of claimOrphanAttachments(db, now - dayMs)) {
        if (reservations.has(id)) continue
        try {
          await rm(path, { force: true })
          forgetAttachment(db, id)
        } catch (error) { failure ??= error }
      }
      if (failure) throw failure
    },
  }
}

export type AttachmentStore = ReturnType<typeof createAttachmentStore>

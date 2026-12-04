import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const maxUploadBytes = 50 * 1024 * 1024
const defaultTtlMs = 30 * 60_000

export type StagedUploadRecord = {
  id: string
  scopeId: string
  grantGen: number
  filename: string
  filePath: string
  sizeBytes: number
  createdAtMs: number
}

export type DownloadOwner =
  | { scopeId: string; grantGen: number }
  | 'main'
  | 'quarantined'

export type ScopedDownloadRecord = {
  id: string
  guid: string
  scopeId: string
  grantGen: number
  url: string
  suggestedFilename: string
  filePath: string
  state: 'in_progress' | 'completed' | 'canceled'
  receivedBytes: number
  totalBytes: number
  createdAtMs: number
  updatedAtMs: number
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || 'file').replace(/[\0/\\]/gu, '_')
  const cleaned = base.replace(/^\.+/u, '_').slice(0, 180)
  return cleaned || 'file'
}

async function moveFileUnique(srcPath: string, destDir: string, rawFilename: string): Promise<string> {
  await fs.mkdir(destDir, { recursive: true })
  const safeName = sanitizeFilename(rawFilename)
  const ext = path.extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName

  for (let attempt = 0; ; attempt += 1) {
    const suffix = attempt < 200 ? String(attempt) : crypto.randomUUID()
    const candidateName = attempt === 0 ? safeName : `${stem} (${suffix})${ext}`
    const candidatePath = path.join(destDir, candidateName)
    try {
      try {
        await fs.link(srcPath, candidatePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        await fs.copyFile(srcPath, candidatePath, fs.constants.COPYFILE_EXCL)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    await fs.unlink(srcPath)
    return candidatePath
  }
}

export class DesktopFileHandoff {
  readonly stateDir: string
  readonly uploadsDir: string
  readonly downloadsStagingDir: string
  readonly humanDownloadsDir: string
  private readonly ttlMs: number
  private readonly uploads = new Map<string, StagedUploadRecord>()
  private readonly downloadsById = new Map<string, ScopedDownloadRecord>()
  private readonly downloadIdByGuid = new Map<string, string>()
  private readonly mainDownloadByGuid = new Map<string, { suggestedFilename: string; createdAtMs: number; updatedAtMs: number }>()
  private readonly quarantinedDownloadByGuid = new Map<string, { createdAtMs: number; updatedAtMs: number }>()
  private readonly sweepTimer: ReturnType<typeof setInterval>

  constructor(options: {
    stateDir?: string
    humanDownloadsDir?: string
    ttlMs?: number
  } = {}) {
    this.stateDir = options.stateDir ?? path.join(os.homedir(), '.hachimi-desktop-daemon')
    this.uploadsDir = path.join(this.stateDir, 'uploads')
    this.downloadsStagingDir = path.join(this.stateDir, 'downloads-staging')
    this.humanDownloadsDir = options.humanDownloadsDir ?? path.join(os.homedir(), 'Downloads')
    this.ttlMs = options.ttlMs ?? defaultTtlMs
    this.sweepTimer = setInterval(() => {
      void this.sweepExpired()
    }, 60_000)
    this.sweepTimer.unref()
  }

  async init(): Promise<void> {
    await fs.mkdir(this.uploadsDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(this.downloadsStagingDir, { recursive: true, mode: 0o700 })
  }

  async stageUpload(params: {
    scopeId: string
    grantGen: number
    filename: string
    content: Buffer
  }): Promise<StagedUploadRecord> {
    if (params.content.length > maxUploadBytes) {
      throw new Error('upload_too_large')
    }
    await this.init()
    const id = crypto.randomUUID()
    const filename = sanitizeFilename(params.filename)
    const filePath = path.join(this.uploadsDir, `${id}-${filename}`)
    await fs.writeFile(filePath, params.content, { mode: 0o600 })
    const record: StagedUploadRecord = {
      id,
      scopeId: params.scopeId,
      grantGen: params.grantGen,
      filename,
      filePath,
      sizeBytes: params.content.length,
      createdAtMs: Date.now(),
    }
    this.uploads.set(id, record)
    return record
  }

  resolveStagedUpload(id: string, scopeId: string, grantGen: number): StagedUploadRecord | null {
    const record = this.uploads.get(id)
    if (!record) return null
    if (record.scopeId !== scopeId || record.grantGen !== grantGen) return null
    return record
  }

  async consumeUpload(handle: string, scopeId: string, grantGen: number) {
    const record = this.uploads.get(handle) ?? [...this.uploads.values()].find(file => file.filePath === handle)
    if (!record || record.scopeId !== scopeId || record.grantGen !== grantGen || record.createdAtMs + this.ttlMs <= Date.now()) {
      throw new Error('invalid_staged_file')
    }
    const buffer = await fs.readFile(record.filePath)
    if (!this.uploads.delete(record.id)) throw new Error('invalid_staged_file')
    await fs.unlink(record.filePath)
    return { name: record.filename, mimeType: 'application/octet-stream', buffer }
  }

  recordDownloadStart(params: {
    guid: string
    url: string
    suggestedFilename: string
    owner: DownloadOwner
  }): ScopedDownloadRecord | null {
    if (params.owner === 'main' || (typeof params.owner === 'object' && params.owner.scopeId === 'main')) {
      const now = Date.now()
      this.mainDownloadByGuid.set(params.guid, {
        suggestedFilename: sanitizeFilename(params.suggestedFilename),
        createdAtMs: now,
        updatedAtMs: now,
      })
      return null
    }
    if (params.owner === 'quarantined') {
      // Unattributed downloads must never enter humanDownloadsDir.
      const now = Date.now()
      this.quarantinedDownloadByGuid.set(params.guid, { createdAtMs: now, updatedAtMs: now })
      return null
    }
    const id = crypto.randomUUID()
    const now = Date.now()
    const record: ScopedDownloadRecord = {
      id,
      guid: params.guid,
      scopeId: params.owner.scopeId,
      grantGen: params.owner.grantGen,
      url: params.url,
      suggestedFilename: sanitizeFilename(params.suggestedFilename),
      filePath: path.join(this.downloadsStagingDir, params.guid),
      state: 'in_progress',
      receivedBytes: 0,
      totalBytes: 0,
      createdAtMs: now,
      updatedAtMs: now,
    }
    this.downloadsById.set(id, record)
    this.downloadIdByGuid.set(params.guid, id)
    return record
  }

  async recordDownloadProgress(params: {
    guid: string
    state: 'inProgress' | 'completed' | 'canceled'
    receivedBytes: number
    totalBytes: number
  }): Promise<void> {
    const id = this.downloadIdByGuid.get(params.guid)
    if (id) {
      const record = this.downloadsById.get(id)
      if (!record) return
      record.receivedBytes = params.receivedBytes
      record.totalBytes = params.totalBytes
      record.updatedAtMs = Date.now()
      if (params.state === 'completed') {
        record.state = 'completed'
      } else if (params.state === 'canceled') {
        record.state = 'canceled'
        await fs.unlink(record.filePath).catch(() => undefined)
      }
      return
    }

    const quarantinedEntry = this.quarantinedDownloadByGuid.get(params.guid)
    if (quarantinedEntry) {
      const stagedPath = path.join(this.downloadsStagingDir, params.guid)
      quarantinedEntry.updatedAtMs = Date.now()
      if (params.state === 'completed' || params.state === 'canceled') {
        this.quarantinedDownloadByGuid.delete(params.guid)
        await fs.unlink(stagedPath).catch(() => undefined)
      }
      return
    }

    const mainEntry = this.mainDownloadByGuid.get(params.guid)
    const stagedPath = path.join(this.downloadsStagingDir, params.guid)
    if (!mainEntry) {
      if (params.state === 'completed' || params.state === 'canceled') {
        await fs.unlink(stagedPath).catch(() => undefined)
      }
      return
    }
    mainEntry.updatedAtMs = Date.now()
    if (params.state === 'completed') {
      await moveFileUnique(stagedPath, this.humanDownloadsDir, mainEntry.suggestedFilename)
      this.mainDownloadByGuid.delete(params.guid)
    } else if (params.state === 'canceled') {
      this.mainDownloadByGuid.delete(params.guid)
      await fs.unlink(stagedPath).catch(() => undefined)
    }
  }

  listScopeDownloads(scopeId: string, grantGen: number): ScopedDownloadRecord[] {
    const out: ScopedDownloadRecord[] = []
    for (const record of this.downloadsById.values()) {
      if (record.scopeId === scopeId && record.grantGen === grantGen) out.push(record)
    }
    return out
  }

  async readScopedDownload(id: string, scopeId: string, grantGen: number): Promise<{
    record: ScopedDownloadRecord
    content: Buffer
  } | null> {
    const record = this.downloadsById.get(id)
    if (!record) return null
    if (record.scopeId !== scopeId || record.grantGen !== grantGen) return null
    if (record.state !== 'completed') throw new Error(`download_not_ready:${record.state}`)
    const content = await fs.readFile(record.filePath)
    return { record, content }
  }

  async cleanupScope(scopeId: string, maxGrantGen?: number): Promise<void> {
    const removals: Promise<void>[] = []
    for (const [id, upload] of this.uploads.entries()) {
      if (upload.scopeId !== scopeId) continue
      if (maxGrantGen !== undefined && upload.grantGen > maxGrantGen) continue
      this.uploads.delete(id)
      removals.push(fs.unlink(upload.filePath).catch(() => undefined))
    }
    for (const [id, download] of this.downloadsById.entries()) {
      if (download.scopeId !== scopeId) continue
      if (maxGrantGen !== undefined && download.grantGen > maxGrantGen) continue
      this.downloadsById.delete(id)
      this.downloadIdByGuid.delete(download.guid)
      removals.push(fs.unlink(download.filePath).catch(() => undefined))
    }
    await Promise.all(removals)
  }

  async sweepExpired(): Promise<void> {
    const cutoff = Date.now() - this.ttlMs
    const removals: Promise<void>[] = []
    for (const [id, upload] of this.uploads.entries()) {
      if (upload.createdAtMs >= cutoff) continue
      this.uploads.delete(id)
      removals.push(fs.unlink(upload.filePath).catch(() => undefined))
    }
    for (const [id, download] of this.downloadsById.entries()) {
      if (download.updatedAtMs >= cutoff) continue
      this.downloadsById.delete(id)
      this.downloadIdByGuid.delete(download.guid)
      removals.push(fs.unlink(download.filePath).catch(() => undefined))
    }
    for (const [guid, mainEntry] of this.mainDownloadByGuid.entries()) {
      if (mainEntry.updatedAtMs >= cutoff) continue
      this.mainDownloadByGuid.delete(guid)
    }
    for (const [guid, entry] of this.quarantinedDownloadByGuid.entries()) {
      if (entry.updatedAtMs >= cutoff) continue
      this.quarantinedDownloadByGuid.delete(guid)
      removals.push(fs.unlink(path.join(this.downloadsStagingDir, guid)).catch(() => undefined))
    }
    await Promise.all(removals)
  }

  async close(): Promise<void> {
    clearInterval(this.sweepTimer)
    const removals: Promise<void>[] = []
    for (const upload of this.uploads.values()) {
      removals.push(fs.unlink(upload.filePath).catch(() => undefined))
    }
    for (const download of this.downloadsById.values()) {
      removals.push(fs.unlink(download.filePath).catch(() => undefined))
    }
    for (const guid of this.quarantinedDownloadByGuid.keys()) {
      removals.push(fs.unlink(path.join(this.downloadsStagingDir, guid)).catch(() => undefined))
    }
    this.uploads.clear()
    this.downloadsById.clear()
    this.downloadIdByGuid.clear()
    this.mainDownloadByGuid.clear()
    this.quarantinedDownloadByGuid.clear()
    await Promise.all(removals)
  }
}

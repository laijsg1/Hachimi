import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tokenCount, usageIdentifier, usageRowLimit } from '../model-usage-values.ts'
import { bytes, number, protobuf } from './agy-metadata-protobuf.ts'
import { readTransaction } from './database.ts'

export type GenerationCount = {
  rowid: number
  model: string | null
  inputMiss: number | null
  cacheRead: number | null
  output: number | null
  bad: boolean
}

export type GenerationWindow = {
  capture: 'read' | 'partial' | 'missing' | 'unavailable' | 'ambiguous'
  rows: GenerationCount[]
}

type Watermark = { rowid: number | null; device: bigint; inode: bigint; anchor: string | null }
type Snapshot = { capture: 'read'; mark: Watermark; rows: GenerationCount[] } | {
  capture: 'missing' | 'unavailable' | 'ambiguous'
}
type Baseline = Watermark | 'new' | 'ambiguous' | 'unavailable'

function decode(rowid: number, data: unknown): GenerationCount {
  try {
    if (!(data instanceof Uint8Array) || data.byteLength > 16 * 1024 * 1024) throw new Error()
    const payload = bytes(protobuf(data), 1)[0]
    if (!payload) throw new Error()
    const fields = protobuf(payload)
    const counts = bytes(fields, 4).flatMap(protobuf)
    const model = bytes(fields, 19).at(-1)
    return {
      rowid, model: model && model.length <= 128 ? usageIdentifier(model.toString('utf8')) : null, inputMiss: tokenCount(number(counts, 2)),
      cacheRead: tokenCount(number(counts, 5)), output: tokenCount(number(counts, 3)), bad: false,
    }
  } catch {
    return { rowid, model: null, inputMiss: null, cacheRead: null, output: null, bad: true }
  }
}

function anchorDigest(db: DatabaseSync, rowid: number) {
  const row = db.prepare('SELECT data FROM gen_metadata WHERE rowid=?').get(rowid)
  if (!row) return null
  if (!(row.data instanceof Uint8Array)) return 'bad:' + typeof row.data
  const parsed = decode(rowid, row.data)
  return parsed.bad
    ? 'raw:' + createHash('sha256').update(row.data).digest('hex')
    : 'counts:' + JSON.stringify([parsed.rowid, parsed.model, parsed.inputMiss, parsed.cacheRead, parsed.output])
}

function snapshot(path: string, baseline?: Baseline): Snapshot {
  try {
    const identity = lstatSync(path, { bigint: true })
    if (!identity.isFile()) return { capture: 'unavailable' }
    if (typeof baseline === 'object' && (baseline.device !== identity.dev || baseline.inode !== identity.ino)) {
      return { capture: 'ambiguous' }
    }
    using db = new DatabaseSync(path, { readOnly: true })
    const opened = lstatSync(path, { bigint: true })
    if (!opened.isFile() || opened.dev !== identity.dev || opened.ino !== identity.ino) return { capture: 'ambiguous' }
    return readTransaction(db, () => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='gen_metadata' AND type='table'").get()) {
        return { capture: 'missing' }
      }
      const rowid = db.prepare('SELECT max(rowid) AS top FROM gen_metadata').get()?.top
      if (rowid !== null && !Number.isSafeInteger(rowid)) return { capture: 'unavailable' }
      const top = rowid as number | null
      const mark = { rowid: top, device: identity.dev, inode: identity.ino, anchor: null as string | null }
      if (baseline === undefined) {
        mark.anchor = top === null ? null : anchorDigest(db, top)
        return { capture: 'read', mark, rows: [] }
      }
      const after = typeof baseline === 'object' ? baseline.rowid : null
      if (typeof baseline === 'object' && after !== null && anchorDigest(db, after) !== baseline.anchor) return { capture: 'ambiguous' }
      const statement = after === null
        ? db.prepare('SELECT rowid AS gen_rowid,data FROM gen_metadata ORDER BY rowid')
        : db.prepare('SELECT rowid AS gen_rowid,data FROM gen_metadata WHERE rowid > ? ORDER BY rowid')
      const rows: GenerationCount[] = []
      for (const row of after === null ? statement.iterate() : statement.iterate(after)) {
        if (rows.length === usageRowLimit) return { capture: 'unavailable' }
        if (typeof row.gen_rowid !== 'number' || !Number.isSafeInteger(row.gen_rowid)) return { capture: 'unavailable' }
        rows.push(decode(row.gen_rowid, row.data))
      }
      return { capture: 'read', mark, rows }
    })
  } catch (error) {
    return { capture: error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'unavailable' }
  }
}

export function generationStorage(home: string | undefined) {
  if (!home) return
  try {
    const root = join(realpathSync(home), '.gemini', 'antigravity-cli')
    // Resolve a prepared Workbench link before starting the child.
    const approved = lstatSync(root, { throwIfNoEntry: false }) ? realpathSync(root) : root
    return (sessionId: string) => generationCounter(root, sessionId, approved)
  } catch { return }
}

function generationCounter(expectedRoot: string, sessionId: string, approved: string) {
  const file = usageIdentifier(sessionId) ? sessionId + '.db' : null
  function read(baseline?: Baseline): Snapshot {
    if (!file) return { capture: 'unavailable' }
    try {
      const provider = realpathSync(expectedRoot)
      if (provider !== approved) return { capture: 'ambiguous' }
      const dir = join(provider, 'conversations')
      if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) return { capture: 'unavailable' }
      return snapshot(join(dir, file), baseline)
    } catch (error) {
      return { capture: error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'unavailable' }
    }
  }
  return {
    baseline(fresh: boolean): Baseline {
      const before = read()
      if (before.capture === 'read') return before.mark
      if (fresh && before.capture === 'missing') return 'new'
      return fresh ? 'unavailable' : 'ambiguous'
    },
    window(baseline: Baseline): GenerationWindow {
      if (baseline === 'ambiguous' || baseline === 'unavailable') return { capture: baseline, rows: [] }
      const after = read(baseline)
      if (after.capture !== 'read') return { capture: after.capture, rows: [] }
      return { capture: after.rows.some(({ bad }) => bad) ? 'partial' : 'read', rows: after.rows }
    },
  }
}

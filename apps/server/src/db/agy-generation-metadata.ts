import { createHash } from 'node:crypto'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import { protobuf, bytes, text, number } from './agy-metadata-protobuf.ts'

function decode(data: Uint8Array, markers: Record<string, string>) {
  const payload = bytes(protobuf(data), 1)[0]
  if (!payload) throw new Error('Generation metadata payload unavailable')
  const fields = protobuf(payload)
  const system = text(fields, 1)
  const usage = bytes(fields, 4).flatMap(protobuf)
  const messages = bytes(fields, 2).flatMap((message) => bytes(protobuf(message), 3)).map((part) => part.toString('utf8'))
  const tools = bytes(fields, 8).map((tool) => {
    const fields = protobuf(tool)
    return { name: text(fields, 1), bytes: (bytes(fields, 2)[0]?.length ?? 0) + (bytes(fields, 3)[0]?.length ?? 0) }
  })
  return {
    model: text(fields, 19) || null,
    inputMiss: number(usage, 2), cacheRead: number(usage, 5), output: number(usage, 3),
    systemBytes: Buffer.byteLength(system), systemSha256: createHash('sha256').update(system).digest('hex'), tools,
    markers: Object.fromEntries(Object.entries(markers).filter(([, marker]) => marker).map(([key, marker]) => [key, {
      system: system.split(marker).length - 1,
      messages: messages.reduce((count, message) => count + message.split(marker).length - 1, 0),
    }])),
  }
}

export async function readAgyGenerationMetadata(path: string, markers: Record<string, string> = {}) {
  let source: DatabaseSync | undefined
  let snapshot: DatabaseSync | undefined
  let directory: string | undefined
  try {
    if (!(await lstat(path)).isFile()) return { status: 'missing' as const, rows: [] }
    directory = await mkdtemp(join(tmpdir(), 'hachimi-agy-snapshot-'))
    const copy = join(directory, 'snapshot.db')
    // SQLite backup takes a coherent read-only snapshot including committed WAL frames.
    source = new DatabaseSync(path, { readOnly: true })
    await backup(source, copy)
    snapshot = new DatabaseSync(new URL('?immutable=1', pathToFileURL(copy)), { readOnly: true })
    const raw = snapshot.prepare('SELECT rowid AS generation_rowid, data FROM gen_metadata ORDER BY rowid').all()
    const rows = raw.flatMap(({ generation_rowid: rowid, data }) => {
      if (typeof rowid !== 'number' || !(data instanceof Uint8Array)) return []
      try { return [{ rowid, ...decode(data, markers) }] }
      catch { return [] }
    })
    return { status: rows.length === raw.length ? 'read' as const : 'partial' as const, rawRows: raw.length, rows }
  } catch (error) {
    return { status: isMissing(error) ? 'missing' as const : 'unavailable' as const, rows: [] }
  } finally {
    snapshot?.close()
    source?.close()
    if (directory) await rm(directory, { recursive: true, force: true })
  }
}

function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

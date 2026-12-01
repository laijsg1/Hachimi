import { createHash } from 'node:crypto'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

type Field = { number: number; value: number | Buffer }

function protobuf(bytes: Uint8Array): Field[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const fields: Field[] = []
  let offset = 0
  function varint() {
    let value = 0n
    for (let shift = 0n; shift < 70n && offset < buffer.length; shift += 7n) {
      const byte = buffer[offset++]!
      value |= BigInt(byte & 127) << shift
      if (byte < 128) return value
    }
    throw new Error('Invalid protobuf varint')
  }
  while (offset < buffer.length) {
    const tag = Number(varint())
    const number = tag >>> 3
    const wire = tag & 7
    if (!number) throw new Error('Invalid protobuf field')
    if (wire === 0) {
      const value = varint()
      fields.push({ number, value: Number(value) })
      continue
    }
    const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > buffer.length) throw new Error('Invalid protobuf field size')
    if (wire === 2) fields.push({ number, value: buffer.subarray(offset, offset + size) })
    offset += size
  }
  return fields
}

function bytes(fields: Field[], number: number) {
  return fields.flatMap((field) => field.number === number && Buffer.isBuffer(field.value) ? [field.value] : [])
}
function text(fields: Field[], number: number) { return bytes(fields, number).map((value) => value.toString('utf8')).join('') }
function number(fields: Field[], key: number) {
  const field = fields.find((field) => field.number === key && typeof field.value === 'number')
  return typeof field?.value === 'number' && Number.isSafeInteger(field.value) ? field.value : null
}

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

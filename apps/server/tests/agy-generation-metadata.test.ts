import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readAgyGenerationMetadata } from '../src/db/agy-generation-metadata.ts'
import { openDatabase } from '../src/db/database.ts'

function field(tag: number, value: number | string | Buffer) {
  if (typeof value === 'number') return Buffer.from([tag * 8, value])
  const bytes = Buffer.from(value)
  return Buffer.concat([Buffer.from([tag * 8 + 2, bytes.length]), bytes])
}

it('reads generation indexes from a coherent read-only WAL snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-metadata-test-'))
  try {
    const path = join(root, 'agy.db')
    using db = openDatabase(path)
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
    const add = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
    const usage = Buffer.concat([field(2, 91), field(3, 7), field(5, 39)])
    const body = Buffer.concat([field(1, 'fixture prompt'), field(4, usage), field(8, Buffer.concat([
      field(1, 'probe_tool'), field(2, 'read'), field(3, '{}'),
    ]))])
    add.run(0, field(1, body))
    add.run(1, Buffer.from([0xff]))
    expect(await readAgyGenerationMetadata(path, { fixture: 'fixture prompt' })).toMatchObject({
      status: 'partial', rawRows: 2, rows: [{
        rowid: 0, inputMiss: 91, output: 7, cacheRead: 39,
        markers: { fixture: { system: 1, messages: 0 } }, tools: [{ name: 'probe_tool', bytes: 6 }],
      }],
    })
    expect(await readAgyGenerationMetadata(join(root, 'missing.db'))).toEqual({ status: 'missing', rows: [] })
  } finally { await rm(root, { recursive: true, force: true }) }
})

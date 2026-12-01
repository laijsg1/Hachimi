import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../src/db/database.ts'

function varint(value: number) {
  let n = BigInt.asUintN(64, BigInt(value))
  const bytes: number[] = []
  while (n >= 128n) {
    bytes.push(Number(n & 127n) + 128)
    n >>= 7n
  }
  return Buffer.from([...bytes, Number(n)])
}

function field(tag: number, value: number | string | Buffer) {
  if (typeof value === 'number') return Buffer.concat([varint(tag * 8), varint(value)])
  const bytes = Buffer.from(value)
  return Buffer.concat([varint(tag * 8 + 2), varint(bytes.length), bytes])
}

export function seedGeneration(home: string, session: string) {
  const dir = join(home, '.gemini/antigravity-cli/conversations')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = openDatabase(join(dir, session + '.db'), 0)
  db.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
  const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
  return {
    add(rowid: number, model: string, miss: number, read: number, output: number, hidden: string) {
      const tool = Buffer.concat([field(1, hidden), field(2, hidden), field(3, hidden)])
      const usage = Buffer.concat([field(2, miss), field(3, output), field(5, read)])
      const data = field(1, Buffer.concat([field(1, hidden), field(2, field(3, hidden)), field(4, usage), field(8, tool), field(19, model)]))
      insert.run(rowid, data)
    },
    bad(rowid: number) { insert.run(rowid, Buffer.from([0xff])) },
    [Symbol.dispose]() { db.close() },
  }
}

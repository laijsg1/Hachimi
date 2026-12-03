import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

function varint(value: number) {
  const bytes = []
  while (value >= 128) {
    bytes.push(128 + value % 128)
    value = Math.floor(value / 128)
  }
  return Buffer.from([...bytes, value])
}

function field(tag: number, value: number | Buffer) {
  if (typeof value === 'number') return Buffer.concat([varint(tag * 8), varint(value)])
  return Buffer.concat([varint(tag * 8 + 2), varint(value.length), value])
}

export async function createGenerationWriter(home: string, sessionId: string) {
  const directory = join(home, '.gemini/antigravity-cli/conversations')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, sessionId + '.db')
  const { openDatabase } = await import('../../../apps/server/src/db/database.ts')
  using db = openDatabase(path, 0)
  db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
  return (model: string, counts: { miss: number; read: number; output: number }, tools: string[]) => {
    const usage = Buffer.concat([field(2, counts.miss), field(3, counts.output), field(5, counts.read)])
    const payload = Buffer.concat([field(4, usage), ...tools.map(name => field(8, field(1, Buffer.from(name)))), field(19, Buffer.from(model))])
    using writer = openDatabase(path, 0)
    writer.prepare('INSERT INTO gen_metadata (data) VALUES (?)').run(field(1, payload))
  }
}

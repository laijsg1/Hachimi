import { DatabaseSync } from 'node:sqlite'
import { migrate } from './migrations.ts'

export function openDatabase(path: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
    transaction(db, () => migrate(db))
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function transaction<Result>(db: DatabaseSync, write: () => Result): Result {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

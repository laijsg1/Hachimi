import { DatabaseSync } from 'node:sqlite'
import { schemaVersion } from './migration-model-routing.ts'
import { migrate } from './migrations.ts'

export function openDatabase(path: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
    if (db.prepare('PRAGMA user_version').get()?.user_version !== schemaVersion) {
      db.exec('PRAGMA foreign_keys = OFF')
      transaction(db, () => {
        migrate(db)
        if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('数据库外键校验失败')
      })
      db.exec('PRAGMA foreign_keys = ON')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function transaction<Result>(db: DatabaseSync, write: () => Result): Result {
  return inTransaction(db, 'BEGIN IMMEDIATE', write)
}

export function readTransaction<Result>(db: DatabaseSync, read: () => Result): Result {
  return inTransaction(db, 'BEGIN', read)
}

function inTransaction<Result>(db: DatabaseSync, begin: string, write: () => Result): Result {
  db.exec(begin)
  try {
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

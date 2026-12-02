import { DatabaseSync } from 'node:sqlite'
import { latestVersion, migrate } from './migrations.ts'

const memoryTemplates = new Map<number, Uint8Array>()

function openMigratedDatabase(path: string, target = latestVersion) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
    if (db.prepare('PRAGMA user_version').get()?.user_version !== target) {
      db.exec('PRAGMA foreign_keys = OFF')
      transaction(db, () => {
        migrate(db, target)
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

export function openDatabase(path: string, target = latestVersion) {
  if (path === ':memory:') {
    let template = memoryTemplates.get(target)
    if (!template) {
      template = createTemplateDatabase(target)
      memoryTemplates.set(target, template)
    }
    return cloneDatabase(template)
  }
  return openMigratedDatabase(path, target)
}

type SerializableDatabase = DatabaseSync & {
  serialize(): Uint8Array
  deserialize(buffer: Uint8Array): void
}

export function createTemplateDatabase(target = latestVersion) {
  const db = openMigratedDatabase(':memory:', target) as SerializableDatabase
  try {
    return db.serialize()
  } finally {
    db.close()
  }
}

export function cloneDatabase(serialized: Uint8Array): DatabaseSync {
  const db = new DatabaseSync(':memory:') as SerializableDatabase
  try {
    db.deserialize(serialized)
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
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

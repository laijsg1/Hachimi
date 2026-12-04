import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './database.ts'

export function claimGateway(db: DatabaseSync, pid: number, isRunning: (pid: number) => boolean) {
  transaction(db, () => {
    const previous = Number(readState(db, 'gateway.pid'))
    if (Number.isSafeInteger(previous) && previous > 0 && isRunning(previous)) {
      throw new Error('数据库已有运行中的网关')
    }
    saveState(db, 'gateway.pid', String(pid))
    const nextEpoch = Number(readState(db, 'desktop.controller_epoch') ?? 0) + 1
    if (!Number.isSafeInteger(nextEpoch) || nextEpoch < 1) throw new Error('desktop_controller_epoch_invalid')
    saveState(db, 'desktop.controller_epoch', String(nextEpoch))
  })
  return () => {
    db.prepare("DELETE FROM kv_state WHERE key = 'gateway.pid' AND value = ?").run(String(pid))
  }
}

export function readDesktopControllerEpoch(db: DatabaseSync): number {
  const value = Number(readState(db, 'desktop.controller_epoch'))
  return Number.isSafeInteger(value) && value > 0 ? value : 1
}

export function nextDesktopGrantGen(db: DatabaseSync, scopeId: string) {
  return transaction(db, () => {
    const key = 'desktop.grant:' + scopeId
    const generation = Number(readState(db, key) ?? 0) + 1
    if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('desktop_grant_exhausted')
    saveState(db, key, String(generation))
    return generation
  })
}

export function getWorkerPaths(db: DatabaseSync) {
  return db.prepare("SELECT value FROM kv_state WHERE key LIKE 'worker:%'").all()
    .flatMap(({ value }) => typeof value === 'string' ? [value] : [])
}

export function registerWorker(db: DatabaseSync, path: string) {
  saveState(db, 'worker:' + path, path)
}

export function unregisterWorker(db: DatabaseSync, path: string) {
  db.prepare('DELETE FROM kv_state WHERE key = ?').run('worker:' + path)
}

export function readState(db: DatabaseSync, key: string) {
  return db.prepare('SELECT value FROM kv_state WHERE key = ?').get(key)?.value
}

export function saveState(db: DatabaseSync, key: string, value: string) {
  db.prepare(`
    INSERT INTO kv_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}

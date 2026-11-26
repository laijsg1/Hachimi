import { mkdirSync, rmdirSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMissing, removeFile, syncParent } from './durable-file.ts'

function markerExists(path: string) {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if (!isMissing(error)) throw error
    return false
  }
}

export function vaultStartup<T>(directory: string, open: () => T) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const lock = join(directory, '.vault-maintenance')
  mkdirSync(lock, { mode: 0o700 })
  try {
    if (markerExists(join(directory, 'vault-restore.pending'))) throw new Error('vault_restore_incomplete')
    return open()
  } finally {
    rmdirSync(lock)
  }
}

export function readCompletedVaultRestore(directory: string) {
  const marker = join(directory, 'vault-restore.complete')
  if (!markerExists(marker)) return
  const identity = readFileSync(marker, 'utf8')
  if (!/^[a-f0-9]{64}$/u.test(identity)) throw new Error('vault_restore_marker_invalid')
  return identity
}

export function finishVaultRestore(directory: string) {
  const marker = join(directory, 'vault-restore.complete')
  if (markerExists(marker)) {
    removeFile(marker)
    syncParent(marker)
  }
}

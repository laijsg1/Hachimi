import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { readState, saveState } from './runtime-state.ts'

const prefix = 'ambient.repo-private.'
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/gu, ' ').trim()
const hashName = (name: string) => createHash('sha256').update(name).digest('hex')
const repositoryNames = z.record(z.string(), z.string())

function blockedNames(encoded: string) {
  return repositoryNames.parse(JSON.parse(encoded))
}

export function rememberPrivateRepositories(db: DatabaseSync, grantId: string, privateRepos: readonly string[], publicRepos: readonly string[]) {
  if (!privateRepos.length && !publicRepos.length) return
  const key = prefix + grantId
  const stored = readState(db, key)
  const names = typeof stored === 'string' ? blockedNames(stored) : {}
  for (const name of publicRepos) delete names[hashName(normalize(name))]
  for (const name of privateRepos) names[hashName(normalize(name))] = hashName(normalize(name.split('/')[1] ?? ''))
  const result = JSON.stringify(names)
  if (result !== stored && (stored || result !== '{}')) saveState(db, key, result)
}

export function forgetPrivateRepositories(db: DatabaseSync, grantId: string) {
  db.prepare('DELETE FROM kv_state WHERE key = ?').run(prefix + grantId)
}

export function namesPrivateRepository(db: DatabaseSync, query: string) {
  const entries = db.prepare("SELECT value FROM kv_state WHERE key >= ? AND key < ?").all(prefix, 'ambient.repo-private/')
  if (!entries.length) return false
  const hashes = new Set(entries.flatMap(({ value }) => {
    const names = blockedNames(String(value))
    return [...Object.keys(names), ...Object.values(names)]
  }))
  const words = normalize(query).split(' ')
  for (let start = 0; start < words.length; start++) {
    let phrase = ''
    for (let end = start; end < words.length; end++) {
      phrase += (end > start ? ' ' : '') + words[end]
      if (hashes.has(hashName(phrase))) return true
    }
  }
  return false
}

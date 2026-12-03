import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import type { Runtime } from './session-cache-runtime.ts'

export type Experiment = {
  parentDir: string
  evidenceDir: string
  runtime: Runtime
  signal: AbortSignal
  keep: boolean
  measurements: Record<string, unknown>
}

export async function createEvidenceDirectory(base = process.env.HACHIMI_V8_EVIDENCE_DIR ??
  join(homedir(), '.codex', 'session-cache-v8-evidence-' + new Date().toLocaleDateString('sv-SE'))) {
  await mkdir(base, { recursive: true, mode: 0o700 })
  return mkdtemp(join(base, 'run-'))
}

export async function writeResult(directory: string, result: unknown) {
  const temp = join(directory, randomUUID() + '.tmp')
  await writeFile(temp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  await rename(temp, join(directory, 'result.json'))
}

export async function snapshotDatabase(source: string, directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temp = join(directory, randomUUID() + '.sqlite')
  try {
    using db = openDatabase(source)
    db.prepare('VACUUM INTO ?').run(temp)
    // Check the exported file, including every usage table in the source schema.
    db.prepare('ATTACH DATABASE ? AS evidence').run(temp)
    const integrity = db.prepare('PRAGMA evidence.integrity_check').all()
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') throw new Error('v8_snapshot_integrity')
    const tables = db.prepare("SELECT name FROM evidence.sqlite_schema WHERE type='table'").all().map(r => r.name)
    const usage = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name GLOB 'model_usage_*'").all()
    for (const table of ['usage_attempts', 'usage_calls', 'session_bindings', ...usage.map(r => r.name)]) {
      if (!tables.includes(table)) throw new Error('v8_snapshot_missing_table_' + table)
    }
    db.exec('DETACH DATABASE evidence')
    await chmod(temp, 0o444)
    await rename(temp, join(directory, 'gateway.sqlite'))
  } finally { await rm(temp, { force: true }) }
}

export async function cleanupExperiment(runDirectory: string, authenticationDirectory: string, keep: boolean) {
  try { await rm(authenticationDirectory, { recursive: true, force: true }) }
  finally { if (!keep) await rm(runDirectory, { recursive: true, force: true }) }
}

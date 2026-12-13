import { chmod, copyFile, mkdir, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { openDatabase, openReadOnlyDatabase } from '../db/database.ts'
import {
  backupDatabaseToFileInDb,
  computeShiftedTimeline,
  conversationImportRequestSchema,
  DEFAULT_MIN_LEAD_BEFORE_NOW_MS,
  DEFAULT_SESSION_GAP_MS,
  DEFAULT_TURN_STEP_MS,
  IMPORT_PROVENANCE,
  importConversationHistoryInDb,
  importedHistoricalSessionId,
  importedMessageSchema,
  importedSessionSchema,
  listConversationImportsFromDb,
  probeRecallContextFromDb,
  readMemoryConsolidationStatusFromDb,
  readSessionMessagesAfterSeqFromDb,
  readThreadMaxSeqMapFromDb,
  WHOLE_WEEK_MS,
} from '../db/conversation-import.ts'
import type {
  ConversationImportRecord,
  ConversationImportRequest,
  ImportedMessageInput,
  ImportedSessionInput,
  MemoryConsolidationStatus,
  MemoryUsageTelemetry,
  ResolvedImportedMessage,
  SessionConsolidationStatus,
  ShiftedTimeline,
} from '../db/conversation-import.ts'

export {
  computeShiftedTimeline,
  conversationImportRequestSchema,
  DEFAULT_MIN_LEAD_BEFORE_NOW_MS,
  DEFAULT_SESSION_GAP_MS,
  DEFAULT_TURN_STEP_MS,
  IMPORT_PROVENANCE,
  importedHistoricalSessionId,
  importedMessageSchema,
  importedSessionSchema,
  WHOLE_WEEK_MS,
}

export type {
  ConversationImportRecord,
  ConversationImportRequest,
  ImportedMessageInput,
  ImportedSessionInput,
  MemoryConsolidationStatus,
  MemoryUsageTelemetry,
  ResolvedImportedMessage,
  SessionConsolidationStatus,
  ShiftedTimeline,
}

/**
 * Imports a chronological conversation history into a Hachimi SQLite database using the
 * authentic production `turns` + `messages` + `memory_distillation` + `settleContextEntry` path.
 */
export function importConversationHistory(
  dbPath: string,
  request: ConversationImportRequest,
): ConversationImportRecord {
  const db = openDatabase(dbPath)
  try {
    return importConversationHistoryInDb(db, request)
  } finally {
    db.close()
  }
}

export function listConversationImports(dbPath: string): ConversationImportRecord[] {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return listConversationImportsFromDb(db)
  } finally {
    db.close()
  }
}

export function readMemoryConsolidationStatus(
  dbPath: string,
  sessionId?: string,
): MemoryConsolidationStatus {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return readMemoryConsolidationStatusFromDb(db, sessionId)
  } finally {
    db.close()
  }
}

export function probeRecallContext(
  dbPath: string,
  sessionId: string,
  input: { query?: string; aroundSeq?: number; workerTurnId?: string },
) {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return probeRecallContextFromDb(db, sessionId, input)
  } finally {
    db.close()
  }
}

export function readThreadMaxSeqMap(dbPath: string, primarySessionId: string): Record<string, number> {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return readThreadMaxSeqMapFromDb(db, primarySessionId)
  } finally {
    db.close()
  }
}

export function readSessionMessagesAfterSeq(dbPath: string, sessionId: string, afterSeq: number) {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return readSessionMessagesAfterSeqFromDb(db, sessionId, afterSeq)
  } finally {
    db.close()
  }
}

/**
 * Creates a standalone, transactionally consistent SQLite snapshot of `sourceDbPath` at `targetDbPath`
 * via SQLite `VACUUM INTO`, eliminating WAL/SHM hazards so isolated probe runs never share mutable DB state.
 */
export async function createConsistentSqliteSnapshot(
  sourceDbPath: string,
  targetDbPath: string,
): Promise<string> {
  const resolvedSource = resolve(sourceDbPath)
  const resolvedTarget = resolve(targetDbPath)
  if (resolvedSource === resolvedTarget) {
    throw new Error('snapshot_target_must_differ_from_source')
  }
  await mkdir(dirname(resolvedTarget), { recursive: true, mode: 0o700 })
  await Promise.all([
    rm(resolvedTarget, { force: true }),
    rm(resolvedTarget + '-wal', { force: true }),
    rm(resolvedTarget + '-shm', { force: true }),
  ])
  const db = openDatabase(resolvedSource)
  try {
    backupDatabaseToFileInDb(db, resolvedTarget)
  } finally {
    db.close()
  }
  await chmod(resolvedTarget, 0o600)
  return resolvedTarget
}

/**
 * Clones a previously created consistent single-file SQLite snapshot into a fresh isolated path
 * for an individual probe query (zero shared DB or WAL state across probe queries).
 */
export async function cloneConsistentSqliteSnapshot(
  snapshotDbPath: string,
  targetDbPath: string,
): Promise<string> {
  const resolvedSnapshot = resolve(snapshotDbPath)
  const resolvedTarget = resolve(targetDbPath)
  if (resolvedSnapshot === resolvedTarget) {
    throw new Error('snapshot_clone_target_must_differ_from_snapshot')
  }
  await mkdir(dirname(resolvedTarget), { recursive: true, mode: 0o700 })
  await Promise.all([
    rm(resolvedTarget, { force: true }),
    rm(resolvedTarget + '-wal', { force: true }),
    rm(resolvedTarget + '-shm', { force: true }),
  ])
  await copyFile(resolvedSnapshot, resolvedTarget)
  await chmod(resolvedTarget, 0o600)
  return resolvedTarget
}

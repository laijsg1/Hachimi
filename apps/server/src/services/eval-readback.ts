import { openDatabase, openReadOnlyDatabase } from '../db/database.ts'
import {
  countEvaluationActiveSupervisorJobsInDb,
  readEvaluationAutonomyTraceFromDb,
  readEvaluationPushDeliveriesFromDb,
  readEvaluationWatchSourcesFromDb,
  seedEvaluationMemoryItemsInDb,
  seedEvaluationTaskThreadInDb,
} from '../db/eval-readback.ts'
import type {
  EvaluationAutonomyTrace,
  EvaluationHandback,
  EvaluationMemorySeedItem,
  EvaluationModelExecution,
  EvaluationPushDelivery,
  EvaluationPushDeliveryFilter,
  EvaluationRouterDecision,
  EvaluationSupervisorAutoReply,
  EvaluationSupervisorJob,
  EvaluationThreadCheckin,
  EvaluationWatchSourceLink,
} from '../db/eval-readback.ts'
import type { MemoryItem } from '@hachimi/protocol'

export type {
  EvaluationAutonomyTrace,
  EvaluationHandback,
  EvaluationMemorySeedItem,
  EvaluationModelExecution,
  EvaluationPushDelivery,
  EvaluationPushDeliveryFilter,
  EvaluationRouterDecision,
  EvaluationSupervisorAutoReply,
  EvaluationSupervisorJob,
  EvaluationThreadCheckin,
  EvaluationWatchSourceLink,
}

export function seedEvaluationMemoryItems(
  dbPath: string,
  items: readonly EvaluationMemorySeedItem[],
  now = Date.now(),
): MemoryItem[] {
  const db = openDatabase(dbPath)
  try {
    return seedEvaluationMemoryItemsInDb(db, items, now)
  } finally {
    db.close()
  }
}

export function seedEvaluationTaskThread(
  dbPath: string,
  input: { title: string; body: string },
  now = Date.now(),
): { sessionId: string } {
  const db = openDatabase(dbPath)
  try {
    return seedEvaluationTaskThreadInDb(db, input, now)
  } finally {
    db.close()
  }
}

export function readEvaluationPushDeliveries(
  dbPath: string,
  filter?: EvaluationPushDeliveryFilter,
): EvaluationPushDelivery[] {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return readEvaluationPushDeliveriesFromDb(db, filter)
  } finally {
    db.close()
  }
}

export function readEvaluationWatchSources(
  dbPath: string,
): Record<string, EvaluationWatchSourceLink> {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return readEvaluationWatchSourcesFromDb(db)
  } finally {
    db.close()
  }
}

export function readEvaluationAutonomyTrace(dbPath: string): EvaluationAutonomyTrace {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return readEvaluationAutonomyTraceFromDb(db)
  } finally {
    db.close()
  }
}

export function countEvaluationActiveSupervisorJobs(dbPath: string): number {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return countEvaluationActiveSupervisorJobsInDb(db)
  } finally {
    db.close()
  }
}

import { openDatabase, openReadOnlyDatabase } from '../db/database.ts'
import { planPublicSearch } from './ambient-query.ts'
import {
  readEvaluationChatDreamStateFromDb,
  seedEvaluationChatHistoryInDb,
  seedEvaluationChatWatchesInDb,
} from '../db/eval-readback-chat-dream.ts'
import type {
  EvaluationChatDreamNoticeRow,
  EvaluationChatDreamState,
  EvaluationChatDreamWatchRow,
  EvaluationChatDreamWatermarkRow,
  EvaluationChatHistoryInput,
  EvaluationChatHistoryResult,
  EvaluationChatHistorySessionInput,
  EvaluationChatHistoryTurnInput,
  EvaluationChatInterestCandidateRow,
  EvaluationChatWatchSeedInput,
  EvaluationChatWatchSeedResult,
  EvaluationRecallProbeResult,
} from '../db/eval-readback-chat-dream.ts'
import type {
  EvaluationMemoryProvenance,
  EvaluationMemoryProvenanceEntry,
} from '../db/eval-readback-memory-provenance.ts'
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
  EvaluationChatDreamNoticeRow,
  EvaluationChatDreamState,
  EvaluationChatDreamWatchRow,
  EvaluationChatDreamWatermarkRow,
  EvaluationChatHistoryInput,
  EvaluationChatHistoryResult,
  EvaluationChatHistorySessionInput,
  EvaluationChatHistoryTurnInput,
  EvaluationChatInterestCandidateRow,
  EvaluationChatWatchSeedInput,
  EvaluationChatWatchSeedResult,
  EvaluationHandback,
  EvaluationMemoryProvenance,
  EvaluationMemoryProvenanceEntry,
  EvaluationMemorySeedItem,
  EvaluationModelExecution,
  EvaluationPushDelivery,
  EvaluationPushDeliveryFilter,
  EvaluationRecallProbeResult,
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

export function seedEvaluationChatHistory(
  dbPath: string,
  input: EvaluationChatHistoryInput,
): EvaluationChatHistoryResult {
  const db = openDatabase(dbPath)
  try {
    return seedEvaluationChatHistoryInDb(db, input)
  } finally {
    db.close()
  }
}

export function seedEvaluationChatWatches(
  dbPath: string,
  watches: readonly EvaluationChatWatchSeedInput[],
  nowMs = Date.now(),
): EvaluationChatWatchSeedResult {
  const resolved = watches.map((watch) => {
    if (watch.resolvedPublicQuery) return watch
    const planned = planPublicSearch(watch.entityKind, watch.publicSearchQuery)
    return {
      ...watch,
      ...(planned && {
        entityId: planned.entityId,
        publicSearchQuery: planned.publicSearchQuery ?? watch.publicSearchQuery,
        resolvedPublicQuery: planned.resolvedPublicQuery,
      }),
    }
  })
  const db = openDatabase(dbPath)
  try {
    return seedEvaluationChatWatchesInDb(db, resolved, nowMs, planPublicSearch)
  } finally {
    db.close()
  }
}

export function readEvaluationChatDreamState(
  dbPath: string,
  nowMs = Date.now(),
  options?: { recallQueries?: readonly string[]; primarySessionId?: string },
): EvaluationChatDreamState {
  const db = openReadOnlyDatabase(dbPath)
  try {
    return readEvaluationChatDreamStateFromDb(db, nowMs, options)
  } finally {
    db.close()
  }
}

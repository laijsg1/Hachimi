import { defaultBackgroundNeonTimeoutMs } from '../acp/model-tier-channel.ts'
import type { openDatabase } from '../db/database.ts'
import { claimDream, commitDream, memoryPressureRatio, releaseDream } from '../db/memory-dream.ts'
import { latestForgetRevision } from '../db/memory-forget-chain.ts'
import { memorySnapshot } from '../memory-format.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import { dreamReply, editFormat, memoryInference, redacted, resolveWindowEdits } from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'
import { filterGuardedEdits } from './memory-unlearn-guard.ts'

const prompt = [
  'Orient: inspect both memory buckets, sessions, pressureBuckets and the absolute date. Default to {"operations":[]}.',
  'Gather Cross-Session Signal: add an implicit workflow habit to user ONLY when the same recurring habit or pattern is independently supported by human messages across at least 2 distinct sessionIds in sessions. Unrelated topics in different sessions do not count. Single-session review already ran—never re-extract single-session facts, quotations, drafts, hypotheticals, routine specs, or one-off tasks/errands.',
  'Consolidate: merge genuine duplicate active facts atomically. Resolve updates from newer dated human evidence (message date records when the statement was made) conservatively: (1) on a clear durable contradiction, replace with the clean current fact; (2) on an explicit new constraint limiting applicability (such as a stated health, mobility, schedule, or circumstance limit on an earlier routine or habit), replace to preserve the underlying fact or preference while clearly qualifying its current applicability using only stated evidence—never fabricate unstated details; (3) on circumstantial, temporary, or ambiguous remarks, preserve existing memories verbatim untouched. Only convert relative dates to absolute dates when a durable milestone, dated event, or deadline actually needs anchoring—never stamp today’s date onto timeless profiles, preferences, or transient events.',
  `Prune: preserve all existing active memories verbatim by default. Retire an item ONLY if it has an explicit past expiry/end date strictly before date. Shorten verbose items ONLY for buckets listed in pressureBuckets (>=${Math.round(memoryPressureRatio * 100)}% full). Never forget. Never restore a fact the user asked to forget.`,
  editFormat,
].join(' ')

export async function runDream(db: ReturnType<typeof openDatabase>, deps: MemoryInference) {
  const snapshot = claimDream(db, deps.now(), deps.semanticTimeZone)
  if (!snapshot) return 'deferred' as const
  try {
    const activeGroups = snapshot.groups.filter(g => g.messages.length > 0)
    const pressureBuckets = (['user', 'memory'] as const).filter(bucket => {
      const budget = snapshot.memory.budgets?.[bucket]
      return Boolean(budget && budget.usedBytes >= budget.limitBytes * memoryPressureRatio)
    })
    const semanticDate = formatSemanticCalendarDate((deps.semanticNow ?? deps.now)(), deps.semanticTimeZone)
    const input = redacted(deps, redact => ({
      date: semanticDate,
      sessionCount: activeGroups.length,
      pressureBuckets,
      snapshot: redact(memorySnapshot(snapshot.memory.items)),
      sessions: activeGroups.map(g => ({ sessionId: g.session, kind: g.title === null ? 'primary' : 'thread',
        title: redact(g.title ?? ''), cwd: redact(g.cwd ?? ''), messages: g.messages.map(m => ({ id: m.id, date: m.date, human: redact(m.human) })) })),
    }))
    const { operations } = await memoryInference(
      deps,
      'neon',
      prompt,
      input,
      dreamReply,
      undefined,
      'memory_dream',
      { timeoutMs: defaultBackgroundNeonTimeoutMs },
    )
    const validIds = new Set(activeGroups.flatMap(g => g.messages.map(m => m.id)))
    const resolved = resolveWindowEdits(operations, snapshot.memory.items, validIds)
    const guarded = resolved.length && latestForgetRevision(db) <= snapshot.forgetRevision
      ? await filterGuardedEdits(db, resolved, deps, {
        redact: text => redacted(deps, redact => redact(text)),
      })
      : resolved
    return redacted(deps, redact => commitDream(db, snapshot, guarded, deps.now(), redact))
  } finally { releaseDream(db, snapshot.token) }
}

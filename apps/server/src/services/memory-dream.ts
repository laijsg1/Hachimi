import type { openDatabase } from '../db/database.ts'
import { claimDream, commitDream, releaseDream } from '../db/memory-dream.ts'
import { memorySnapshot } from '../memory-format.ts'
import { dreamReply, editFormat, memoryInference, redacted, resolveWindowEdits } from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'

const prompt = [
  'Orient: inspect both memory buckets, sessionCount, pressureBuckets and the absolute date. Default to {"operations":[]}.',
  'Gather Cross-Session Signal: add an implicit workflow habit to user ONLY when independently supported across at least 2 distinct sessions (sessionCount >= 2). Single-session review already ran—never re-extract single-session facts, quotations, drafts, hypotheticals, routine specs, or one-off tasks/errands.',
  'Consolidate: merge genuine duplicate active facts atomically and resolve direct contradictions using newer dated human evidence. Only convert relative dates to absolute dates when a durable milestone or deadline actually needs anchoring—never stamp today’s date onto timeless profiles, preferences, or transient events.',
  'Prune: preserve all existing active memories verbatim by default. Retire an item ONLY if it has an explicit past expiry/end date strictly before date. Shorten verbose items ONLY for buckets listed in pressureBuckets (>=80% full). Never forget. Never restore a fact the user asked to forget.',
  editFormat,
].join(' ')

export async function runDream(db: ReturnType<typeof openDatabase>, deps: MemoryInference) {
  const snapshot = claimDream(db, deps.now())
  if (!snapshot) return 'deferred' as const
  try {
    const pressureBuckets = (['user', 'memory'] as const).filter(bucket => {
      const budget = snapshot.memory.budgets?.[bucket]
      return Boolean(budget && budget.usedBytes >= budget.limitBytes * 0.8)
    })
    const input = redacted(deps, redact => ({
      date: new Date(deps.now()).toISOString().slice(0, 10),
      sessionCount: snapshot.groups.length,
      pressureBuckets,
      snapshot: redact(memorySnapshot(snapshot.memory.items)),
      sessions: snapshot.groups.map(g => ({ sessionId: g.session, kind: g.title === null ? 'primary' : 'thread',
        title: redact(g.title ?? ''), cwd: redact(g.cwd ?? ''), messages: g.messages.map(m => ({ date: m.date, human: redact(m.human) })) })),
    }))
    const { operations } = await memoryInference(deps, 'neon', prompt, input, dreamReply)
    return redacted(deps, redact => commitDream(db, snapshot, resolveWindowEdits(operations, snapshot.memory.items), deps.now(), redact))
  } finally { releaseDream(db, snapshot.token) }
}

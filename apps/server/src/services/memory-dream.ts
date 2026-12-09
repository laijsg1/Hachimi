import type { openDatabase } from '../db/database.ts'
import { claimDream, commitDream, releaseDream } from '../db/memory-dream.ts'
import { memorySnapshot } from '../memory-format.ts'
import { dreamReply, editFormat, memoryInference, redacted, resolveWindowEdits } from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'

const prompt = [
  'Orient: inspect both memory buckets and the absolute date.',
  'Gather Cross-Session Signal: notice implicit workflow habits supported once in each of different sessions and save them in user.',
  'Consolidate: merge duplicate facts atomically and resolve contradictions using the newer dated evidence. Convert relative dates to absolute dates.',
  'Prune: retire expired items, shorten verbose facts and leave byte headroom. Never forget. Never restore a fact the user asked to forget.',
  editFormat,
].join(' ')

export async function runDream(db: ReturnType<typeof openDatabase>, deps: MemoryInference) {
  const snapshot = claimDream(db, deps.now())
  if (!snapshot) return 'deferred' as const
  try {
    const input = redacted(deps, redact => ({
      date: new Date(deps.now()).toISOString().slice(0, 10), snapshot: redact(memorySnapshot(snapshot.memory.items)),
      sessions: snapshot.groups.map(g => ({ sessionId: g.session, kind: g.title === null ? 'primary' : 'thread',
        title: redact(g.title ?? ''), cwd: redact(g.cwd ?? ''), messages: g.messages.map(m => ({ date: m.date, human: redact(m.human) })) })),
    }))
    const { operations } = await memoryInference(deps, 'neon', prompt, input, dreamReply)
    return redacted(deps, redact => commitDream(db, snapshot, resolveWindowEdits(operations, snapshot.memory.items), deps.now(), redact))
  } finally { releaseDream(db, snapshot.token) }
}

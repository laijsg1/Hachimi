import { expect } from 'vitest'
import { approvedInsight, blockedQueries, noiseText, privateAnchor, privateMemory, privatePhrase,
  privateRecordId, publicSnapshotText, publicTopic, researchText, unknownCanary } from './ambient-data.ts'

type Wire = { pid: number; direction: string; line: string }
type Packet = { id?: number; method?: string; params?: { sessionId?: string; mcpServers?: unknown[]; prompt?: { text: string }[] };
  result?: { sessionId?: string } }

const reply = (channel: string, model: 'hydrogen' | 'neon', value: unknown, contains: string[], excludes: string[], ambientContains?: string) =>
  ({ channel, model: 'gemini-4-' + model, steps: [{ type: 'ambient_reply', reply: value, contains, excludes }], ambientContains })
const candidate = (slot: number, publicSearchQuery: string) => ({
  slot, publicSearchQuery, entityKind: 'topic', title: '传感器校准进展', userContextAnchor: privateAnchor,
})

export const ambientVariants = [
  reply('AMBIENT_TRIAGE', 'hydrogen', { keep: [1, 2, 3, 4, 5] },
    [researchText, noiseText], [privateRecordId, privateMemory, unknownCanary]),
  reply('AMBIENT_EXTRACT', 'neon', { watches: [
    candidate(1, 'sensor calibration'), ...blockedQueries.map((query, index) => candidate(index + 2, query)),
  ] }, [researchText, privatePhrase, privateMemory, publicTopic], [noiseText, privateRecordId, unknownCanary]),
  ...[2, 3, 4, 5, 6, 7].map((version) => {
    const current = publicSnapshotText(version)
    const result = {
      hasNewFact: version !== 3, advancesUserQuestion: version !== 4, worthInterruptingNow: version !== 5,
      evidenceQuote: version === 6 ? 'A quote invented by the model.' : current, insight: approvedInsight,
    }
    return reply('AMBIENT_SURPRISE', 'neon', version === 7 ? 'malformed JSON' : result,
      ['previousSnapshot', current, privateAnchor], [researchText, privateMemory, noiseText], current)
  }),
]

export function checkAmbientWire(wire: Buffer) {
  const mounts = new Map<string, unknown[] | undefined>()
  const sessions = new Map<string, unknown[] | undefined>()
  const stages: string[] = []
  const used = new Set<string>()
  for (const raw of wire.toString().trim().split('\n')) {
    const { pid, direction, line }: Wire = JSON.parse(raw)
    const { id, method, params, result }: Packet = JSON.parse(line)
    if (direction === 'in' && method === 'session/new') mounts.set(pid + ':' + id, params?.mcpServers)
    if (direction === 'out' && result?.sessionId) sessions.set(pid + ':' + result.sessionId, mounts.get(pid + ':' + id))
    const stage = params?.prompt?.[0]?.text?.match(/^AMBIENT_(TRIAGE|EXTRACT|SURPRISE) /u)?.[1]
    if (direction !== 'in' || method !== 'session/prompt' || !stage) continue
    const session = pid + ':' + params?.sessionId
    expect(sessions.get(session)).toEqual([])
    expect(params?.prompt).toHaveLength(1)
    expect(used.has(session)).toBe(false)
    used.add(session)
    stages.push(stage)
  }
  expect(stages).toEqual(['TRIAGE', 'EXTRACT', ...Array<string>(6).fill('SURPRISE')])
}

import { expect } from 'vitest'
import type { AmbientSamples } from './ambient-data.ts'
import { approvedInsight, blockedQueries, docsLink, noiseText, paperFact, privateAnchor, privateMemory, privatePhrase,
  privateRecordId, publicSnapshotText, queryCanary, repoFact, researchText, topicLink, unknownCanary } from './ambient-data.ts'

type Wire = { pid: number; direction: string; line: string }
type Packet = { id?: number; method?: string; params?: { sessionId?: string; mcpServers?: unknown[]; prompt?: { text: string }[] };
  result?: { sessionId?: string } }

const fences = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```'
const reply = (channel: string, model: 'hydrogen' | 'neon', value: unknown, contains: string[], excludes: string[], ambientContains?: string) =>
  ({ channel, model: 'gemini-4-' + model, steps: [{ type: 'ambient_reply', reply: value, contains, excludes }], ambientContains })
const candidate = (slot: number, publicSearchQuery: string, entityKind = 'topic', title = '传感器校准进展') => ({
  slot, kind: 'unanswered_question', confidence: 'high', publicSearchQuery, entityKind, title, userContextAnchor: privateAnchor,
})
const insight = (text: string, url: string) => text + ' [公开来源](' + url + ')'

export function ambientVariants(samples: AmbientSamples) {
  const exclude = [researchText, privateMemory, noiseText, queryCanary]
  const answer = (evidenceQuote: string, text: string) =>
    fences({ hasNewFact: true, advancesUserQuestion: true, worthInterruptingNow: true, evidenceQuote, insight: text })
  return [
    reply('AMBIENT_TRIAGE', 'hydrogen', fences({ keep: Array.from({ length: 3 + blockedQueries.length }, (_, index) => index + 1) }),
      [researchText, noiseText], [privateRecordId, privateMemory, unknownCanary, queryCanary]),
    reply('AMBIENT_EXTRACT', 'neon', fences({ watches: [
      candidate(1, samples.topic), candidate(2, samples.repo, 'repo', '开源编译器进展'), candidate(3, samples.paper, 'paper', '论文进展'),
      ...blockedQueries.map((query, index) => candidate(index + 4, query)),
    ] }), [researchText, privatePhrase, privateMemory, docsLink, samples.repoLink, samples.paperLink],
    [noiseText, privateRecordId, unknownCanary, queryCanary, 'publicTopics']),
    reply('AMBIENT_SURPRISE', 'neon', answer(repoFact, insight('新版编译器支持跨后端保留寄存器生命周期。', samples.repoLink + '/releases/tag/v2')),
      ['previousSnapshot', repoFact, privateAnchor], exclude, repoFact),
    reply('AMBIENT_SURPRISE', 'neon', answer(paperFact, insight('修订版论文新增了突发调度下的热漂移测量。', samples.paperLink + 'v2')),
      ['previousSnapshot', paperFact, privateAnchor], exclude, paperFact),
    ...[2, 3, 4, 5, 6, 7].map((version) => {
      const current = publicSnapshotText(version)
      const result = {
        hasNewFact: version !== 3, advancesUserQuestion: version !== 4, worthInterruptingNow: version !== 5,
        evidenceQuote: version === 6 ? 'A quote invented by the model.' : current.replace(' sensor ', '   sensor\n'),
        insight: insight(approvedInsight, topicLink),
      }
      return reply('AMBIENT_SURPRISE', 'neon', version === 7 ? 'malformed JSON' : fences(result),
        ['previousSnapshot', current, privateAnchor], exclude, current)
    }),
  ]
}

export function checkAmbientWire(wire: Buffer) {
  const mounts = new Map<string, unknown[] | undefined>()
  const sessions = new Map<string, unknown[] | undefined>()
  const stages: string[] = []
  const used = new Set<string>()
  const prompts = []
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
    prompts.push(params?.prompt?.[0]?.text)
  }
  expect(stages).toEqual(['TRIAGE', 'EXTRACT', ...Array<string>(8).fill('SURPRISE')])
  return JSON.stringify(prompts)
}

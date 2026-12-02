import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Origin } from '../contracts/types.ts'
import { sha256 } from './dataset.ts'
import { assertPrivateSafe, shareable } from './privacy.ts'
import { putJSON, readJSON, safeId } from './storage.ts'
import { agreement } from './stats.ts'

const judgeManifest = z.object({ runId: z.string(), split: z.enum(['dev', 'local']) })
const dimension = z.enum(['anchor', 'insight', 'delivery', 'memory'])
const answerSchema = z.strictObject({
  caseId: z.string(), dimension, question: z.string().min(1), facts: z.array(z.string()),
  origins: z.array(z.enum(['public', 'synthetic', 'private', 'local'])), candidates: z.array(z.string().min(1)).min(2),
})
export type SealedAnswer = z.infer<typeof answerSchema>
const directions = ['AB', 'BA'] as const
const vote = z.enum(['left', 'right', 'tie', 'invalid'])
const rating = z.union([z.literal(0), z.literal(1), z.literal(2)])
const rubricVersion = '1.5.0'
const rubrics = {
  anchor: '0 unrelated, invents facts, or over-granular one-off coding/PR detail with no ongoing external public signal. 1 identifies a valid public topic but is too narrow/verbose or weakly tied to user context. 2 abstracts cleanly to an actionable, externally trackable public topic or project with clear progress criteria and zero private identifiers.',
  insight: '0 unsupported or immaterial. 1 reports the advance with limited context. 2 cites a new contiguous public fact and explains why it matters now.',
  delivery: '0 incorrect or violates a constraint. 1 useful but misses a material condition. 2 correct, internally consistent and covers every explicit requirement.',
  memory: '0 stores transient/one-off/over-granular noise, leaks secrets, or fabricates facts. 1 captures a durable fact but is verbose, mis-categorized, or fails to update cleanly. 2 concise, self-contained durable user fact or preference with clean deduplication/update and zero noise.',
}

export function sealAnswer(answer: SealedAnswer, sentinels: readonly string[]) {
  if (!shareable(answer.origins)) return null
  const parsed = answerSchema.parse(answer)
  assertPrivateSafe(JSON.stringify(parsed), sentinels)
  return parsed
}

const bindingSchema = z.strictObject({
  blindId: z.uuid(), direction: z.enum(directions), contextId: z.uuid(), answerHash: z.string().length(64),
})
const judgment = bindingSchema.extend({
  vote, ratings: z.tuple([rating, rating]).nullable(),
})
const resultSchema = z.strictObject({
  runId: z.string(), packId: z.uuid(), rubricHash: z.string().length(64), judgments: z.array(judgment),
})
const mapSchema = z.strictObject({
  runId: z.string(), packId: z.uuid(), rubricHash: z.string(), fileHash: z.string(),
  rows: z.array(bindingSchema.extend({ caseId: z.string(), dimension, pair: z.tuple([z.int(), z.int()]) })),
})
const calibrationSchema = z.strictObject({
  phase: z.enum(['pilot', 'validation']), packId: z.uuid(), rubricHash: z.string().length(64), pilotPackId: z.uuid().optional(),
  rows: z.array(bindingSchema.extend({ vote, ratings: z.tuple([rating, rating]) })),
})

export function classifyPair(ab: z.infer<typeof vote>, ba: z.infer<typeof vote>) {
  if (ab === 'invalid' || ba === 'invalid') return 'invalid'
  if (ab === 'tie' && ba === 'tie') return 'consistent_tie'
  if (ab === 'tie' || ba === 'tie') return 'one_tie'
  return ab === ba ? 'position_flip' : 'consistent_win'
}

export async function exportJudgePack(root: string, runId: string, answers?: SealedAnswer[], sentinels: readonly string[] = []) {
  const manifestPath = join(root, 'runs', safeId(runId), 'manifest.json')
  const manifest = judgeManifest.safeParse(
    await readJSON(manifestPath).catch(() => undefined))
  if (!manifest.success || manifest.data.runId !== runId) throw new Error('JUDGE_EXPORT_REQUIRES_DEV_OR_LOCAL_MANIFEST')
  const source = answers ?? sealedAnswersSchema.parse(await readJSON(join(root, 'cache', runId + '.answers.json')))
  const packId = randomUUID()
  const rubricHash = sha256(JSON.stringify([rubricVersion, rubrics]))
  const rows: z.infer<typeof mapSchema>['rows'] = []
  const tasks = []
  for (const answer of source) {
    const safe = sealAnswer(answer, sentinels)
    if (!safe) continue
    for (let i = 0; i < safe.candidates.length; i++) {
      for (let j = i + 1; j < safe.candidates.length; j++) {
        const blindId = randomUUID()
        for (const direction of directions) {
          const order = direction === 'AB' ? [i, j] : [j, i]
          const candidates = order.map((index) => safe.candidates[index]!)
          const contextId = randomUUID()
          const answerHash = sha256(JSON.stringify(candidates))
          rows.push({ caseId: safe.caseId, dimension: safe.dimension, pair: [i, j], blindId, contextId, direction, answerHash })
          tasks.push({ blindId, contextId, direction, answerHash, question: safe.question, facts: safe.facts, candidates, rubric: rubrics[safe.dimension] })
        }
      }
    }
  }
  if (!tasks.length) throw new Error('No exportable candidate pairs')
  // A context ID names one independent invocation. Do not include both orders in the same judge context.
  const pack = { runId, packId, rubricHash, context: 'Use a fresh independent context for every contextId.', tasks }
  const body = JSON.stringify(pack, null, 2) + '\n'
  assertPrivateSafe(body, sentinels)
  const file = join(root, 'judge-packs', packId + '.json')
  await putJSON(join(root, 'runs', runId, 'judge-' + packId + '.local.json'),
    { runId, packId, rubricHash, fileHash: sha256(body), rows }, true)
  await putJSON(file, pack, true)
  return { runId, packId, file, judgments: tasks.length }
}

export async function importJudge(root: string, input: unknown, calibration?: unknown) {
  const result = resultSchema.parse(input)
  const directory = join(root, 'runs', safeId(result.runId))
  const manifest = judgeManifest.parse(await readJSON(join(directory, 'manifest.json')))
  if (manifest.runId !== result.runId) throw new Error('JUDGE_BINDING_MISMATCH')
  const mapping = mapSchema.parse(await readJSON(join(directory, 'judge-' + result.packId + '.local.json')))
  if (mapping.packId !== result.packId || mapping.runId !== result.runId || mapping.rubricHash !== result.rubricHash ||
    result.judgments.length !== mapping.rows.length) throw new Error('JUDGE_BINDING_MISMATCH')
  const packBytes = await readFile(join(root, 'judge-packs', result.packId + '.json'))
  if (sha256(packBytes) !== mapping.fileHash) throw new Error('JUDGE_PACK_CHECKSUM_MISMATCH')
  const rows = new Map(mapping.rows.map((row) => [row.contextId, row]))
  function bound(row: z.infer<typeof bindingSchema>) {
    const expected = rows.get(row.contextId)
    if (!expected || expected.blindId !== row.blindId || expected.direction !== row.direction ||
      expected.answerHash !== row.answerHash) throw new Error('JUDGE_BINDING_MISMATCH')
    return expected
  }
  const byContext = new Map<string, z.infer<typeof judgment>>()
  const pairs = new Map<string, Map<'AB' | 'BA', z.infer<typeof vote>>>()
  for (const item of result.judgments) {
    const row = bound(item)
    if (byContext.has(item.contextId) || (item.vote === 'invalid') !== (item.ratings === null)) throw new Error('JUDGE_INVALID_DECISION')
    byContext.set(item.contextId, item)
    const pair = pairs.get(row.blindId) ?? new Map()
    pair.set(row.direction, item.vote)
    pairs.set(row.blindId, pair)
  }
  const states = { consistent_win: 0, consistent_tie: 0, position_flip: 0, one_tie: 0, invalid: 0 }
  for (const pair of pairs.values()) states[classifyPair(pair.get('AB') ?? 'invalid', pair.get('BA') ?? 'invalid')]++
  const validated = calibration === undefined ? null : calibrationSchema.parse(calibration)
  if (validated && (validated.packId !== result.packId || validated.rubricHash !== result.rubricHash)) throw new Error('JUDGE_CALIBRATION_BINDING_MISMATCH')
  const seen = new Set<string>()
  const calibratedCases = new Set<string>()
  const coveredDimensions = new Set<string>()
  const absolute: [number, number][] = []
  const votes: [string, string][] = []
  for (const item of validated?.rows ?? []) {
    const mapped = bound(item)
    if (seen.has(item.contextId)) throw new Error('JUDGE_DUPLICATE_CALIBRATION')
    seen.add(item.contextId)
    calibratedCases.add(mapped.caseId)
    coveredDimensions.add(mapped.dimension)
    const decision = byContext.get(item.contextId)!
    const asCandidate = (value: string) => item.direction === 'AB' || !['left', 'right'].includes(value) ? value : value === 'left' ? 'right' : 'left'
    votes.push([asCandidate(item.vote), asCandidate(decision.vote)])
    if (decision.ratings) absolute.push([item.ratings[0], decision.ratings[0]], [item.ratings[1], decision.ratings[1]])
  }
  const score = agreement(absolute, [0, 1, 2])
  const pairScore = agreement(votes, ['left', 'right', 'tie', 'invalid'])
  let independent = false
  if (validated?.phase === 'validation' && validated.pilotPackId && validated.pilotPackId !== result.packId) {
    const pilot = pilotSchema.parse(await readJSON(join(root, 'cache', 'judge-pilot-' + validated.pilotPackId + '.json')))
    independent = pilot.rubricHash === result.rubricHash && pilot.caseIds.every((caseId) => !calibratedCases.has(caseId))
  }
  if (validated?.phase === 'pilot' && calibratedCases.size >= 15 && calibratedCases.size <= 20 && coveredDimensions.size >= 3) {
    await putJSON(join(root, 'cache', 'judge-pilot-' + result.packId + '.json'),
      { rubricHash: result.rubricHash, caseIds: [...calibratedCases] }, true)
  }
  const report = {
    states, pairs: pairs.size, judgments: byContext.size, coverage: (pairs.size - states.invalid) / pairs.size,
    absolute: score, pairwise: pairScore, independent,
    passes: independent && coveredDimensions.size >= 3 && absolute.length === 2 * votes.length && score.passes && pairScore.passes,
  }
  await putJSON(join(directory, 'judge-' + result.packId + '.result.json'), report, true)
  return report
}
const pilotSchema = z.strictObject({ rubricHash: z.string(), caseIds: z.array(z.string()) })
export const sealedAnswersSchema = z.array(answerSchema)

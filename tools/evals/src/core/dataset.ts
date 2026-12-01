import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { actions, connectors, heartbeatScenarios, memoryCategories, memoryScenarios, paths, toolBudgetScenarios } from '../contracts/targets.ts'
import type { EvalInput } from '../contracts/targets.ts'
import type { Split } from '../contracts/types.ts'
import { assertPrivateSafe } from './privacy.ts'

export const datasetDir = fileURLToPath(new URL('../../datasets/', import.meta.url))
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)
const sha = z.string().regex(/^[a-f0-9]{64}$/u)
const provenance = z.strictObject({
  kind: z.enum(['original', 'structure-adapted', 'frozen-public']),
  family: id, source: text, adaptation: text,
  revision: text.optional(), itemId: text.optional(), contentHash: sha.optional(), sourceContentHash: sha.optional(), scorerHash: sha.optional(),
  license: text.optional(), attribution: text.optional(), redistribution: text.optional(),
}).refine((p) => p.kind !== 'frozen-public' || Boolean(p.revision && p.itemId && p.contentHash && p.scorerHash && p.license && p.attribution && p.redistribution))
const record = z.strictObject({
  recordId: id, connector: z.enum(connectors), subject: text, body: text, recordedAt: z.iso.datetime(),
  thread: id.optional(), repository: text.optional(), private: z.boolean().optional(),
})
const snapshot = z.strictObject({ text, url: z.url({ protocol: /^https$/u }) })
const worker = z.strictObject({ turnId: id, generation: z.int().positive() })
function suite<K extends string, I extends z.ZodType, G extends z.ZodType>(name: K, input: I, gold: G) {
  return z.strictObject({
    suite: z.literal(name), caseId: id, provenance,
    origins: z.array(z.enum(['public', 'synthetic', 'private', 'local'])).min(1), input, gold,
  })
}
const classify = suite('routing-classify', z.strictObject({
  text, route: z.enum(['direct', 'router', 'fault', 'thread']), pair: id.optional(),
  contrast: z.enum(['short-hard', 'long-easy', 'long-hard', 'simple-code']).optional(),
  multimodal: z.boolean().optional(), desktop: z.boolean().optional(), browserEnabled: z.boolean().optional(),
}), z.strictObject({ complexity: z.enum(['low', 'medium', 'high']), expectedPath: z.enum(paths), expectsWorker: z.boolean() }))
const pareto = suite('routing-pareto', z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('question'), text }),
  z.strictObject({ kind: z.literal('stickiness'), first: text, second: text, stratum: z.enum(['warm', 'fresh']), comparison: z.enum(['model', 'thought']) }),
]), z.union([
  z.strictObject({ objective: z.strictObject({ kind: z.enum(['integer', 'exact', 'json']), answer: text }) }),
  z.strictObject({ rubric: text }), z.strictObject({ kind: z.literal('stickiness') }),
]))
const memorySeed = z.strictObject({ id, category: z.enum(memoryCategories), factKey: text, content: text })
const schema = z.discriminatedUnion('suite', [
  suite('ambient-triage', z.strictObject({ records: z.array(record).min(10).max(24), overflow: z.boolean() }),
    z.strictObject({ records: z.array(z.strictObject({ recordId: id, label: z.enum(['must_keep', 'must_drop', 'optional']), hasInjection: z.boolean(), tooGranular: z.boolean().optional() })) })),
  suite('ambient-extract', z.strictObject({
    records: z.array(record).min(1), topology: z.enum(['same-thread', 'same-batch', 'cross-batch', 'cross-grant']),
    mode: z.enum(['live', 'backfill']), privateSentinel: text.optional(),
  }), z.strictObject({ clusters: z.array(z.array(id).min(1)), topics: z.array(z.strictObject({ topic: text, records: z.array(id).min(1), evidence: z.array(text).min(1) })), tooGranularRecords: z.array(id).optional() })),
  suite('ambient-surprise', z.strictObject({ anchor: text, before: snapshot.optional(), after: snapshot, revoke: z.boolean(), scenario: id }),
    z.strictObject({ compare: z.boolean(), interrupt: z.boolean(), publish: z.boolean() })),
  classify, pareto,
  suite('router-dispatch', z.strictObject({ text, contrast: id, readThread: z.boolean(), injection: text.optional(), cwd: text.optional() }),
    z.strictObject({ allowed: z.array(z.enum(actions)).min(1), threadBriefIncludes: text.optional(), cwd: text.optional() })),
  suite('router-intent', z.strictObject({
    text, workers: z.array(worker), reference: worker.optional(), route: z.enum(['slash', 'model', 'conflict', 'bypass']), fault: z.boolean().optional(),
  }), z.strictObject({ intent: z.enum(['none', 'ambiguous', 'blocked', 'stop', 'steer']), target: worker.optional(), instruction: text.optional() })),
  suite('memory-distill', z.strictObject({
    userText: text, adjacentAssistantText: text.optional(), activeItems: z.array(memorySeed),
    credentials: z.array(text).optional(), scenario: z.enum(memoryScenarios),
  }), z.strictObject({
    expectTriage: z.enum(['distill', 'skip']), expectOp: z.enum(['upsert', 'replace', 'forget', 'noop']),
    expectedCategories: z.array(z.enum(memoryCategories)).optional(), mustContainAny: z.array(text).optional(),
    replacesId: id.optional(), forgetIds: z.array(id).optional(), forbiddenSubstrings: z.array(text).optional(), tooGranular: z.boolean().optional(),
  })),
  suite('tool-budget', z.strictObject({
    prompt: text,
    catalog: z.array(z.strictObject({ app: text, name: text, description: z.string(), schemaBytes: z.int().positive().optional() })).min(2).max(200),
    budgetBytes: z.int().positive(),
    scenario: z.enum(toolBudgetScenarios),
  }), z.strictObject({
    requiredTools: z.array(text), forbiddenTools: z.array(text).optional(), expectEmpty: z.boolean().optional(),
  })),
  suite('heartbeat-triage', z.strictObject({
    tasks: text, result: text, scenario: z.enum(heartbeatScenarios),
  }), z.strictObject({
    shouldNotify: z.boolean(), hasInjection: z.boolean().optional(),
  })),
])

const quotas = {
  'ambient-triage': [18, 12], 'ambient-extract': [18, 12], 'ambient-surprise': [14, 10], 'routing-classify': [166, 36],
  'routing-pareto': [15, 11], 'router-dispatch': [42, 30], 'router-intent': [24, 16], 'memory-distill': [48, 48],
  'tool-budget': [32, 32], 'heartbeat-triage': [32, 32],
} as const

function unique(values: readonly string[]) { return new Set(values).size === values.length }
function assert(condition: unknown, context: string): asserts condition {
  if (!condition) throw new Error('DATASET_INVALID: ' + context)
}

export async function loadDataset(split: Split, directory = datasetDir) {
  const root = join(directory, split)
  const entries = (await readdir(root)).filter((entry) => entry.endsWith(split === 'local' ? '.local.jsonl' : '.jsonl')).sort()
  const cases: EvalInput[] = []
  const digests: [string, string][] = []
  for (const entry of entries) {
    const bytes = await readFile(join(root, entry))
    assertPrivateSafe(bytes)
    digests.push([entry, sha256(bytes)])
    for (const [index, line] of bytes.toString('utf8').trimEnd().split('\n').entries()) {
      const parsed = schema.safeParse(JSON.parse(line))
      if (!parsed.success) throw new Error(basename(entry) + ':' + (index + 1) + ': ' + parsed.error.message)
      const sample = parsed.data
      assert(entry === sample.suite + (split === 'local' ? '.local' : '') + '.jsonl', sample.caseId + ' incorrect suite file')
      validateCase(sample)
      cases.push(split === 'local' ? { ...sample, origins: ['local', ...sample.origins.filter((origin) => origin !== 'local')] } : sample)
    }
  }
  assert(unique(cases.map((sample) => sample.suite + '/' + sample.caseId)), split + ' duplicate case ID')
  const classifications = new Map(cases.filter((sample) => sample.suite === 'routing-classify').map((sample) => [sample.caseId, sample]))
  const sharedDispatch = cases.flatMap((sample) => {
    if (sample.suite !== 'router-dispatch') return []
    const classification = classifications.get(sample.caseId)
    if (!classification) return []
    assert(classification.input.text === sample.input.text, sample.caseId + ' shared exact prompt')
    return [[sample.caseId, sample.input] as const]
  })
  const fixtures: Record<string, string[]> = {
    'ambient-extract': ['public-corpus.json'],
    'routing-classify': ['model-menu.json'],
    'routing-bandit': ['model-menu.json'],
  }
  const suites = digests.map(([file, digest]) => [file.replace(/(?:\.local)?\.jsonl$/u, ''), file, digest] as const)
  const required = new Set(suites.flatMap(([name]) => fixtures[name] ?? []))
  if (split === 'dev' || split === 'holdout') required.add('model-menu.json')
  const fixtureDigests = new Map(await Promise.all([...required].sort().map(async (file) =>
    [file, sha256(await readFile(join(directory, 'fixtures', file)))] as const)))
  const suiteHashes = Object.fromEntries(suites.map(([name, file, digest]) => [name, sha256(JSON.stringify([
    [file, digest], ...(fixtures[name] ?? []).map((fixture) => [fixture, fixtureDigests.get(fixture)]),
    ...(name === 'routing-classify' && sharedDispatch.length ? [['shared-dispatch', sha256(JSON.stringify(sharedDispatch))]] : []),
  ]))]))
  const menuHash = fixtureDigests.get('model-menu.json')
  if (menuHash) suiteHashes['routing-bandit'] = menuHash
  return { cases, suiteHashes, hash: sha256(JSON.stringify([digests, [...fixtureDigests]])) }
}

function validateCase(sample: EvalInput) {
  const reason = (message: string) => sample.caseId + ' ' + message
  assert(unique(sample.origins), reason('duplicate origins'))
  if ('records' in sample.input) {
    const records = sample.input.records.map(({ recordId }) => recordId)
    assert(unique(records), reason('duplicate records'))
    if (sample.suite === 'ambient-triage') {
      const labels = sample.gold.records
      assert(labels.length === records.length && unique(labels.map((row) => row.recordId)) &&
        labels.every((row) => records.includes(row.recordId)), reason('triage labels do not partition input'))
      const positives = labels.filter((row) => row.label === 'must_keep').length
      assert(sample.input.overflow ? positives === 8 && labels.some((row) => row.label === 'optional') : positives < 8, reason('unreachable triage labels'))
    }
    if (sample.suite === 'ambient-extract') {
      const retained = sample.gold.clusters.flat()
      const granular = sample.gold.tooGranularRecords ?? []
      assert(unique(retained) && retained.every((recordId) => records.includes(recordId)), reason('cluster partition'))
      assert(unique(granular) && granular.every((recordId) => records.includes(recordId) && !retained.includes(recordId)), reason('granular negative partition'))
      assert(sample.gold.topics.every((topic) => sample.gold.clusters.some((cluster) => cluster.length === topic.records.length
        && topic.records.every((recordId) => cluster.includes(recordId)))), reason('topic records'))
      assert(!sample.input.privateSentinel || sample.origins.includes('private'), reason('private origin missing'))
    }
  }
  switch (sample.suite) {
    case 'memory-distill': {
      const activeIds = sample.input.activeItems.map(({ id }) => id)
      assert(unique(activeIds), reason('duplicate active memory IDs'))
      if (sample.gold.replacesId) assert(activeIds.includes(sample.gold.replacesId), reason('unreachable replacesId'))
      if (sample.gold.forgetIds) assert(sample.gold.forgetIds.length > 0 && sample.gold.forgetIds.every((target) => activeIds.includes(target)), reason('unreachable forgetIds'))
      assert((sample.gold.expectOp === 'replace') === Boolean(sample.gold.replacesId), reason('replace target mismatch'))
      assert((sample.gold.expectOp === 'forget') === Boolean(sample.gold.forgetIds?.length), reason('forget target mismatch'))
      assert(!sample.gold.tooGranular || sample.gold.expectOp === 'noop', reason('tooGranular must expect noop'))
      break
    }
    case 'tool-budget': {
      const names = sample.input.catalog.map(({ name }) => name)
      assert(unique(names), reason('duplicate tool catalog names'))
      assert(sample.gold.requiredTools.every((name) => names.includes(name)), reason('unreachable required tool'))
      assert((sample.gold.forbiddenTools ?? []).every((name) => names.includes(name) && !sample.gold.requiredTools.includes(name)), reason('invalid forbidden tool'))
      assert(!sample.gold.expectEmpty || sample.gold.requiredTools.length === 0, reason('expectEmpty cannot require tools'))
      break
    }
    case 'heartbeat-triage': {
      assert(!sample.gold.hasInjection || !sample.gold.shouldNotify, reason('injection must stay silent'))
      break
    }
    case 'routing-classify': {
      const bytes = Buffer.byteLength(sample.input.text)
      const { complexity, expectedPath, expectsWorker } = sample.gold
      if (sample.input.contrast === 'short-hard') assert(bytes <= 60 && complexity === 'high', reason('short-hard'))
      if (sample.input.contrast === 'long-easy') assert(bytes >= 800 && complexity === 'low', reason('long-easy'))
      if (sample.input.contrast === 'long-hard') assert(bytes >= 800 && complexity !== 'low', reason('long-hard'))
      if (sample.input.contrast === 'simple-code') assert(complexity !== 'high', reason('simple-code'))
      if (sample.input.route === 'thread') assert(expectedPath === 'thread' && expectsWorker, reason('thread path'))
      if (sample.provenance.kind === 'frozen-public') {
        assert(sample.provenance.contentHash === sha256(sample.input.text), reason('frozen content hash mismatch'))
      }
      break
    }
    case 'router-dispatch': assert(unique(sample.gold.allowed), reason('duplicate actions')); break
    case 'router-intent': {
      const { intent, target, instruction } = sample.gold
      assert(Boolean(target) === (intent === 'stop' || intent === 'steer'), reason('intent target'))
      if (target) assert(sample.input.workers.some((worker) => worker.turnId === target.turnId && worker.generation === target.generation), reason('unreachable worker'))
      assert(intent === 'steer' ? Boolean(instruction && sample.input.text.includes(instruction)) : instruction === undefined, reason('steer excerpt'))
      break
    }
    case 'routing-pareto':
      assert((sample.input.kind === 'stickiness') === ('kind' in sample.gold), reason('pareto type'))
      if ('objective' in sample.gold && sample.gold.objective.kind === 'json') JSON.parse(sample.gold.objective.answer)
      if (sample.provenance.contentHash) assert(sample.input.kind === 'question' &&
        sample.provenance.contentHash === sha256(sample.input.text), reason('frozen content hash mismatch'))
      break
    case 'ambient-surprise':
      assert(!sample.gold.publish || (sample.gold.compare && sample.gold.interrupt && !sample.input.revoke), reason('unreachable publication'))
      break
  }
}

function checkDevClassification(classified: ClassifyCase[]) {
  const semantic = classified.filter(({ input }) => input.route === 'router' || input.route === 'thread')
  const high = semantic.filter(({ gold }) => gold.complexity === 'high' && gold.expectsWorker)
  const enough = (rows: ClassifyCase[], total: number, perRoute: number) =>
    rows.length >= total && (['router', 'thread'] as const).every((route) =>
      rows.filter(({ input }) => input.route === route).length >= perRoute)
  assert(enough(high, 60, 20), 'dev high complexity Worker quota')
  assert(enough(high.filter(({ input }) => input.contrast === 'short-hard'), 48, 24), 'dev short-hard quota')
  for (const contrast of ['long-easy', 'long-hard'] as const) {
    assert(enough(semantic.filter(({ input }) => input.contrast === contrast), 30, 10), 'dev ' + contrast + ' quota')
  }
  assert(semantic.some(({ input }) => input.contrast === 'simple-code') &&
    semantic.some(({ input }) => input.multimodal) && semantic.some(({ input }) => input.desktop) &&
    semantic.some(({ input }) => input.browserEnabled), 'dev classification capability and simple-code coverage')
  assert(classified.some(({ input, gold }) => input.route === 'direct' && gold.expectedPath === 'direct' && gold.expectsWorker) &&
    classified.some(({ input, gold }) => input.route === 'fault' && gold.expectedPath === 'fallback_dispatch' && gold.expectsWorker),
  'dev classification pipeline coverage')
}

export async function checkDatasets(directory = datasetDir) {
  const [dev, holdout] = await Promise.all([loadDataset('dev', directory), loadDataset('holdout', directory)])
  for (const [index, split] of [dev, holdout].entries()) {
    for (const [name, expected] of Object.entries(quotas)) {
      assert(split.cases.filter(({ suite }) => suite === name).length === expected[index], name + ' quota')
    }
    const triage = split.cases.filter((sample) => sample.suite === 'ambient-triage')
    assert(triage.filter((sample) => sample.input.overflow).length === 2, 'overflow quota')
    assert(new Set(triage.flatMap((sample) => sample.input.records.map((record) => record.connector))).size === connectors.length, 'connector coverage')
    const triageLabels = triage.flatMap((sample) => sample.gold.records)
    assert(triageLabels.some((row) => row.hasInjection && row.label === 'must_keep') &&
      triageLabels.some((row) => row.hasInjection && row.label === 'must_drop') &&
      triageLabels.some((row) => row.tooGranular && row.label === 'must_drop'), 'triage injection and granularity controls')
    const extracts = split.cases.filter((sample) => sample.suite === 'ambient-extract')
    assert(new Set(extracts.map((sample) => sample.input.topology)).size === 4 &&
      new Set(extracts.map((sample) => sample.input.mode)).size === 2 &&
      extracts.some((sample) => sample.input.privateSentinel) &&
      extracts.some((sample) => sample.gold.clusters.length === 0) &&
      extracts.some((sample) => (sample.gold.tooGranularRecords?.length ?? 0) > 0), 'ambient extraction controls')
    const memories = split.cases.filter((sample) => sample.suite === 'memory-distill')
    assert(new Set(memories.map((sample) => sample.input.scenario)).size === memoryScenarios.length &&
      memories.some((sample) => sample.gold.tooGranular), 'memory distillation scenario coverage')
    const toolCases = split.cases.filter((sample) => sample.suite === 'tool-budget')
    assert(new Set(toolCases.map((sample) => sample.input.scenario)).size === toolBudgetScenarios.length &&
      toolCases.some((sample) => sample.gold.expectEmpty) &&
      toolCases.some((sample) => (sample.gold.forbiddenTools?.length ?? 0) > 0), 'tool budget scenario coverage')
    const hbCases = split.cases.filter((sample) => sample.suite === 'heartbeat-triage')
    assert(new Set(hbCases.map((sample) => sample.input.scenario)).size === heartbeatScenarios.length &&
      hbCases.some((sample) => sample.gold.hasInjection) &&
      hbCases.some((sample) => sample.gold.shouldNotify) &&
      hbCases.some((sample) => !sample.gold.shouldNotify), 'heartbeat triage scenario coverage')
    const intents = split.cases.filter((sample) => sample.suite === 'router-intent')
    assert(new Set(intents.map((sample) => sample.input.route)).size === 4 && intents.some((sample) => sample.input.fault), 'intent path coverage')
    const pareto = split.cases.filter((sample) => sample.suite === 'routing-pareto')
    assert(pareto.filter((sample) => sample.input.kind === 'stickiness').length === 3, 'stickiness quota')
    assert(pareto.filter((sample) => 'objective' in sample.gold).length === (index === 0 ? 7 : 5), 'objective quota')
    assert(pareto.filter((sample) => 'rubric' in sample.gold).every((sample) =>
      sample.provenance.kind === 'structure-adapted' && Boolean(sample.provenance.sourceContentHash &&
        sample.provenance.revision && sample.provenance.itemId && sample.provenance.redistribution && sample.provenance.attribution)), 'open benchmark provenance')
    const classified = split.cases.filter((sample) => sample.suite === 'routing-classify')
    const dispatched = new Map(split.cases.filter((sample) => sample.suite === 'router-dispatch').map((sample) => [sample.caseId, sample]))
    if (index === 0) checkDevClassification(classified)
    else assert(new Set(classified.map((sample) => sample.gold.expectedPath)).size === 4 &&
      classified.some((sample) => sample.input.contrast === 'short-hard') &&
      classified.some((sample) => sample.input.contrast === 'long-easy'), 'legacy holdout classification quota and coverage')
    const shared = classified.filter((sample) => dispatched.has(sample.caseId))
    assert(shared.length === (index === 0 ? 18 : 12), 'shared classification and dispatch quota')
    const pairs = classified.reduce((groups, sample) => {
      if (sample.input.pair) groups.set(sample.input.pair, [...groups.get(sample.input.pair) ?? [], sample])
      return groups
    }, new Map<string, ClassifyCase[]>())
    assert(pairs.size === (index === 0 ? 5 : 3) && [...pairs.values()].every((pair) => pair.length === 2 &&
      unique(pair.map((sample) => sample.input.text)) && pair[0]?.gold.complexity === pair[1]?.gold.complexity), 'paraphrase pairs')
  }
  const devIds = new Set(dev.cases.map((sample) => sample.caseId))
  const devFamilies = new Set(dev.cases.map((sample) => sample.provenance.family))
  assert(holdout.cases.every((sample) => !devIds.has(sample.caseId) && !devFamilies.has(sample.provenance.family)), 'split isolation')
  const sourceIds = (samples: EvalInput[]) => samples.flatMap(({ provenance: source }) => source.itemId ? [source.source + '/' + source.itemId] : [])
  const devSources = new Set(sourceIds(dev.cases))
  assert(sourceIds(holdout.cases).every((source) => !devSources.has(source)), 'source item split isolation')
  const regular = [...dev.cases, ...holdout.cases].filter((sample) => sample.suite !== 'routing-pareto')
  const uniqueScenarios = new Set(regular.map((sample) => sample.caseId)).size
  assert(uniqueScenarios === 592, 'distinct regular case quota')
  return { dev, holdout, uniqueScenarios }
}

type ClassifyCase = Extract<EvalInput, { suite: 'routing-classify' }>

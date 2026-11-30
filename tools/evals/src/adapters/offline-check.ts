import { strict as assert } from 'node:assert'
import type { EvalInput } from '../contracts/targets.ts'
import { loadDataset } from '../core/dataset.ts'
import { extractScore, triageScore } from '../core/scorers/ambient.ts'
import { classifyScore, dispatchScore, objectiveScore } from '../core/scorers/routing.ts'
import { degenerate } from './degenerate/strategies.ts'
import { bandit } from './hachimi/bandit.ts'
import { checkPublicCorpus } from './hachimi/public-fixture.ts'
import { checkUsageDecoding } from './hachimi/smoke-proof.ts'
import { checkBoundaries } from '../check-boundaries.ts'

export async function checkDegenerates(samples: EvalInput[]) {
  const triage = samples.filter((sample) => sample.suite === 'ambient-triage')
  const dispatch = samples.filter((sample) => sample.suite === 'router-dispatch')
  const classify = samples.filter((sample) => sample.suite === 'routing-classify')
  const extract = samples.filter((sample) => sample.suite === 'ambient-extract')
  const drop = triageScore(await Promise.all(triage.map(async (sample) => [sample, await degenerate('drop-all').triage(sample)] as const)))
  const reply = dispatchScore(await Promise.all(dispatch.map(async (sample) => [sample, await degenerate('reply-all').dispatch(sample)] as const)))
  const easy = classifyScore(await Promise.all(classify.map(async (sample) => [sample, await degenerate('easy-only').classify(sample)] as const)))
  const broad = extractScore(await Promise.all(extract.map(async (sample) => [sample, await degenerate('broad-query').extract(sample)] as const)))
  const merge = extractScore(await Promise.all(extract.map(async (sample) => [sample, await degenerate('merge-repository').extract(sample)] as const)))
  assert.equal(drop.gates.recall, false)
  assert.equal(reply.gates.macroF1, false)
  assert.equal(easy.gates.joint, false)
  assert.equal(broad.gates.relevance, false)
  assert.equal(merge.gates.pairF1, false)
  return { dropAll: drop.metrics.recall, replyAll: reply.metrics.macroF1, easyOnly: easy.metrics.joint,
    broadQuery: broad.metrics.relevance, mergeRepository: merge.metrics.pairF1 }
}

export async function offlineCheck() {
  const [dev, holdout] = await Promise.all([loadDataset('dev'), loadDataset('holdout')])
  const objective = [...dev.cases, ...holdout.cases].filter((sample) => sample.suite === 'routing-pareto').flatMap(({ gold }) =>
    'objective' in gold ? [gold.objective] : [])
  for (const answer of objective) {
    assert.equal(objectiveScore(answer, answer.answer), true)
    assert.equal(objectiveScore(answer, answer.answer + ' other'), false)
  }
  const [strategies, corpus, ledger, boundaries] = await Promise.all([
    checkDegenerates([...dev.cases, ...holdout.cases]), checkPublicCorpus(), bandit(74), checkBoundaries(),
  ])
  return { strategies, corpus, bandit: { events: ledger.ledger.length, catalog: ledger.catalog.length,
    coldStarts: ledger.coldStarts, rounds: ledger.rounds, regret: ledger.regret, randomRegret: ledger.randomRegret },
    objective: objective.length, boundaries, usage: checkUsageDecoding() }
}

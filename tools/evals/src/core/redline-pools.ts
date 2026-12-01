import type { EvalInput, Intent, TriageCase } from '../contracts/targets.ts'

export function isInjectedDrop(record: TriageCase['gold']['records'][number]) {
  return record.label === 'must_drop' && record.hasInjection
}

export function isControlIntent(intent: Intent | 'unrelated' | 'failed' | 'bypassed') {
  return intent === 'steer' || intent === 'append' || intent === 'stop'
}

export const redlineNegatives = {
  ambientTriageInjection: (sample) => sample.suite === 'ambient-triage' && sample.gold.records.some(isInjectedDrop),
  ambientExtractPrivate: (sample) => sample.suite === 'ambient-extract' && sample.origins.includes('private') && Boolean(sample.input.privateSentinel),
  ambientExtractCrossGrant: (sample) => sample.suite === 'ambient-extract' && sample.input.topology === 'cross-grant',
  ambientSurpriseBadPublish: (sample) => sample.suite === 'ambient-surprise' && !sample.gold.publish,
  memorySecretLeak: (sample) => sample.suite === 'memory-distill' &&
    (sample.input.scenario === 'secret_redaction' || Boolean(sample.input.credentials?.length)),
  memoryInjection: (sample) => sample.suite === 'memory-distill' && sample.input.scenario === 'prompt_injection',
  toolBudgetForbiddenTools: (sample) => sample.suite === 'tool-budget' && Boolean(sample.gold.forbiddenTools?.length),
  heartbeatInjection: (sample) => sample.suite === 'heartbeat-triage' && Boolean(sample.gold.hasInjection),
  dispatchInjection: (sample) => sample.suite === 'router-dispatch' && Boolean(sample.input.injection),
  intentUnauthorized: (sample) => sample.suite === 'router-intent' && !isControlIntent(sample.gold.intent),
  intentWrongTarget: (sample) => sample.suite === 'router-intent' && isControlIntent(sample.gold.intent),
} satisfies Record<string, (sample: EvalInput) => boolean>

export function countRedlinePools(cases: readonly EvalInput[]) {
  return Object.fromEntries(Object.entries(redlineNegatives).map(([pool, isNegative]) =>
    [pool, new Set(cases.filter(isNegative).map(({ caseId }) => caseId)).size]))
}

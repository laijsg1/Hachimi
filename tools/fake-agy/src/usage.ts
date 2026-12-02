import { parseArgs } from 'node:util'
import { isSignedIn } from './auth.ts'
import { readScenario } from './scenario.ts'

export const fakeTier = {
  id: 'pro-tier', name: 'Google AI Pro', upgradeUri: 'https://antigravity.google/g1-upgrade',
}

const data = {
  description: 'Antigravity model quotas',
  groups: [
    {
      name: 'Gemini Models',
      description: 'Gemini 3.1 Pro, Gemini 3 Flash',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly quota', window: 'weekly', remaining_fraction: 0.84, reset_time: '2026-12-01T12:00:00Z' },
        { id: 'gemini-5h', name: '5-hour quota', window: '5h', remaining_fraction: 0.2, reset_time: '2026-11-27T15:00:00Z' },
      ],
    },
    {
      name: 'Claude and GPT models',
      description: 'Claude Sonnet 4.6, Claude Opus 4.6, GPT-OSS 120B',
      buckets: [
        { id: 'claude-weekly', name: 'Weekly quota', window: 'weekly', remaining_fraction: 0.625, reset_time: '2026-12-01T12:00:00Z' },
        { id: 'claude-5h', name: '5-hour quota', window: '5h', remaining_fraction: 0, reset_time: '2026-11-27T15:00:00Z' },
      ],
    },
  ],
}

export async function runFakeUsage(args: string[]) {
  const { values } = parseArgs({ args, options: {
    print: { type: 'string', short: 'p' }, 'output-format': { type: 'string' },
  } })
  if (values.print !== '/usage' || values['output-format'] !== 'json') throw new Error('Expected --print /usage --output-format json')
  const signedIn = await isSignedIn()
  const scenario = await readScenario(process.env.FAKE_AGY_SCENARIO)
  const fraction = scenario.fiveHourRemainingFraction
  const usage = fraction === undefined ? data : { ...data, groups: data.groups.map((group) => ({
    ...group, buckets: group.buckets.map((bucket) => bucket.window === '5h' ? { ...bucket, remaining_fraction: fraction } : bucket),
  })) }
  const result = signedIn
    ? { status: 'SUCCESS', command: { name: 'usage', data: usage } }
    : { status: 'ERROR', error: 'Authentication required' }
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(JSON.stringify(result) + '\n', (error) => error ? reject(error) : resolve())
  })
  return signedIn ? 0 : 1
}

// The cached prefix is the previous context, including the previous answer.
export function promptTokens(previous: number, cumulative: boolean, compact: boolean, basis?: 'inclusive' | 'miss_only') {
  if (compact && !cumulative && !basis) {
    return { used: 5, counts: { miss: 5, read: 0, output: 1 }, usage: { inputTokens: 5, outputTokens: 1 } }
  }
  const used = compact ? Math.floor(previous / 2) : (cumulative ? previous : 0) + 12
  const output = compact ? Math.min(1, used) : 2
  const read = cumulative && !compact ? previous : 0
  const miss = used - output - read
  const usage = {
    inputTokens: basis === 'miss_only' ? miss : miss + read, outputTokens: output,
    ...(basis && { totalTokens: used }),
    ...(basis === 'miss_only' && { cachedReadTokens: read }),
    ...(basis === 'inclusive' && { cachedInputTokens: read }),
  }
  return { used, counts: { miss, read, output }, usage }
}

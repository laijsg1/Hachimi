import { cli } from './core/cli.ts'
import { isProductSuite } from './contracts/product-targets.ts'
import type { DiffReport } from './contracts/types.ts'

const adapters = () => import('./adapters/registry.ts')

function flagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === flag) return args[i + 1]
    if (arg.startsWith(flag + '=')) return arg.slice(flag.length + 1)
  }
  return undefined
}

function isProductEvalRun(args: string[]): boolean {
  if (args[0] !== 'run') return false
  const suite = flagValue(args.slice(1), '--suite')
  if (suite !== undefined) return isProductSuite(suite)
  const split = flagValue(args.slice(1), '--split')
  const datasetDir = flagValue(args.slice(1), '--dataset-dir')
  const adapter = flagValue(args.slice(1), '--adapter')
  return (adapter === 'hachimi-product' || adapter === 'hachimi-product-fake')
    && (split === 'local' || (split === 'holdout' && datasetDir !== undefined))
}

try {
  const args = process.argv.slice(2)
  const output = isProductEvalRun(args)
    ? await (await adapters()).runProductCli(args.slice(1))
    : await cli(args, {
      factory: async (...factoryArgs) => (await adapters()).createTarget(...factoryArgs),
      check: async (...checkArgs) => (await adapters()).offlineCheck(...checkArgs),
      smoke: async () => (await adapters()).smokeProof(),
      judgeMemory: async (...judgeArgs) => (await adapters()).judgeMemoryRun(...judgeArgs),
      pilot: async (...pilotArgs) => (await adapters()).runResidentPilot(...pilotArgs),
    })
  console.log(JSON.stringify(output, null, 2))
  if (process.argv[2] === 'compare') {
    const { suites } = output as DiffReport
    if (Object.values(suites).some((suite) => suite.verdict !== 'pass' && suite.reason !== 'observation_only')) process.exitCode = 1
  }
  if (output && typeof output === 'object' && 'failed' in output && Number(output.failed) > 0) process.exitCode = 1
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Evaluation failed')
  process.exitCode = 1
}

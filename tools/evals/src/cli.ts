import { cli } from './core/cli.ts'
import type { DiffReport } from './contracts/types.ts'

const adapters = () => import('./adapters/registry.ts')

try {
  const output = await cli(process.argv.slice(2), {
    factory: async (...args) => (await adapters()).createTarget(...args),
    check: async (...args) => (await adapters()).offlineCheck(...args),
    smoke: async () => (await adapters()).smokeProof(),
    judgeMemory: async (...args) => (await adapters()).judgeMemoryRun(...args),
    pilot: async (...args) => (await adapters()).runResidentPilot(...args),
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

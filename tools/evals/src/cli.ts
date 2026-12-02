import { cli } from './core/cli.ts'
import { createTarget, judgeMemoryRun, offlineCheck, runResidentPilot, smokeProof } from './adapters/registry.ts'

try {
  const output = await cli(process.argv.slice(2), { factory: createTarget, check: offlineCheck, smoke: smokeProof, judgeMemory: judgeMemoryRun, pilot: runResidentPilot })
  console.log(JSON.stringify(output, null, 2))
  if (output && typeof output === 'object' && 'failed' in output && Number(output.failed) > 0) process.exitCode = 1
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Evaluation failed')
  process.exitCode = 1
}

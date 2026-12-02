import { release } from 'node:os'
import { probeV1, probeV2 } from './session-cache-continuity.ts'
import { probeV3 } from './session-cache-authorization.ts'
import { probeV4, probeV5 } from './session-cache-discovery.ts'
import { probeV6, probeV7 } from './session-cache-router.ts'
import { probeV8 } from './session-cache-v8.ts'
import { makeRuntime, proofModel, unavailable } from './session-cache-runtime.ts'

const probes = { V1: probeV1, V2: probeV2, V3: probeV3, V4: probeV4, V5: probeV5, V6: probeV6, V7: probeV7, V8: probeV8 }

if (import.meta.main) {
  const name = process.argv[2]
  if (!name || !Object.hasOwn(probes, name)) throw new Error('Select probe V1–V8')
  const runtime = await makeRuntime()
  let version: string | undefined
  const start = new Date().toISOString()
  try {
    const result = await runtime.command(['--version'], runtime.cwd)
    version = result.exitCode === 0 ? result.output : '未提供'
    const data = name === 'V8' ? await probeV8(runtime, version) : await probes[name as keyof typeof probes](runtime)
    process.stdout.write(JSON.stringify({ name, start, version, platform: [process.platform, process.arch, release()],
      requestedModel: proofModel, missingUsage: '未提供', ...data }, null, 2) + '\n')
  } catch (error) {
    process.stdout.write(JSON.stringify({ name, start, version, platform: [process.platform, process.arch, release()],
      requestedModel: proofModel, decision: unavailable, detail: error instanceof Error ? error.message : 'probe failed' }, null, 2) + '\n')
    process.exitCode = 1
  } finally { await runtime.cleanup() }
}

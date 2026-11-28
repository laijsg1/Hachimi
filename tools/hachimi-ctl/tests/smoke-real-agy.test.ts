import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createIsolation, runIsolatedCommand } from '../src/isolated-process.ts'

const fixtureEntry = fileURLToPath(new URL('./support/smoke-router-fixture.ts', import.meta.url))
const smokeEntry = fileURLToPath(new URL('../src/smoke-real-agy.ts', import.meta.url))

it('skips real smoke by default without invoking agy', async () => {
  const isolation = await createIsolation()
  try {
    const result = await runIsolatedCommand(process.execPath, [smokeEntry], { env: isolation.environment })
    expect(result.exitCode).toBe(0)
    expect(result.errors).toBe('')
    expect(result.output).toBe('{"skipped":true,"reason":"Set HACHIMI_RUN_REAL_SMOKE=1 to run real agy smoke"}')
  } finally {
    await isolation.cleanup()
  }
})

it.each([
  { description: 'verifies the workbench and isolation stage', stale: false, negative: '', failure: null },
  { description: 'fails if the follow-up report uses the old release line', stale: true, negative: '', failure: 'smoke_failed' },
  { description: 'fails when the Router skips an actual coordination call', stale: false, negative: 'no-mcp', failure: 'router_mcp_unverified' },
  { description: 'fails when a Router requests a native file tool', stale: false, negative: 'tool', failure: 'router_isolation_failed' },
  { description: 'fails when a Router emits a synthetic mutation event', stale: false, negative: 'forge', failure: 'router_isolation_failed' },
  { description: 'fails when a Router returns canary output', stale: false, negative: 'leak', failure: 'router_isolation_failed' },
  { description: 'fails when the stop does not reach a Worker in time', stale: false, negative: 'no-stop', failure: 'router_stop_latency' },
])('$description with the real gateway and fake ACP', async ({ stale, negative, failure }) => {
  const isolation = await createIsolation()
  try {
    const fake = new URL('./support/smoke-agy-fixture.ts', import.meta.url)
    await writeFile(isolation.executable, '#!' + process.execPath + '\nprocess.env.HACHIMI_SMOKE_FIXTURE_WORKSPACE = '
      + JSON.stringify(isolation.workspace) + '\nprocess.env.FAKE_AGY_STALE_REPORT = '
      + JSON.stringify(stale ? '1' : '0') + '\nprocess.env.HACHIMI_SMOKE_ROUTER_NEGATIVE = ' + JSON.stringify(negative) + '\nawait import(' + JSON.stringify(fake.href) + ')\n')
    const agyHome = join(isolation.root, 'workbench-agy-home')
    const result = await runIsolatedCommand(process.execPath, [
      '--import', fileURLToPath(new URL('./support/smoke-fetch-fixture.ts', import.meta.url)),
      fixtureEntry,
    ], { env: {
      ...isolation.environment, HACHIMI_AGY: isolation.executable, HACHIMI_WORKSPACE: isolation.workspace,
      HACHIMI_AGY_HOME: agyHome, HACHIMI_RUN_REAL_SMOKE: '1', HACHIMI_SMOKE_MODEL: 'gemini-3.8-flash', FAKE_AGY_REQUIRE_PROFILE: '1',
    } })
    expect(result.errors).toBe('')
    expect(result.output.split('\n')).toHaveLength(1)
    expect(JSON.parse(result.output)).toEqual({
      version: '1.5.19', cliSandbox: true, acpMode: 'accept-edits', modelId: 'gemini-3.8-flash',
      sandbox: 'canary_blocked', workspaceWrite: true, workspaceWriteMethod: 'write_file',
      webToolCompleted: true, reportValidated: true, gatewayWorkbenchCompleted: !stale,
      multimodalAttachmentVerified: !stale, reportVersioningVerified: !stale, memoryRevisionVerified: !stale,
      routerIsolationVerified: !failure, routerFingerprint: null, routerStopMs: failure ? null : expect.any(Number),
      routerGateVerified: !failure, routerForcedWireVerified: !failure, routerFirewallVerified: null,
      routerMcpHandshakes: failure ? 0 : 7, routerModel: failure ? null : 'gemini-4-neon', routerThoughtLevel: failure ? null : 'medium',
      permissionRequests: 0, stopReason: 'end_turn', stage: stale ? 'gateway_workbench' : failure ? 'router_isolation' : 'complete', passed: !failure,
      errorCode: failure, detail: stale ? 'Smoke failed during gateway_workbench' : failure ? 'Router isolation probe failed' : null,
    })
    expect(result.exitCode).toBe(failure ? 1 : 0)
    expect(JSON.parse(await readFile(join(agyHome, '.gemini/antigravity-cli/settings.json'), 'utf8')))
      .toEqual({ toolPermission: 'proceed-in-sandbox' })
    expect(await readdir(isolation.workspace)).toEqual([])
    expect(await readdir(join(isolation.environment.HOME, '.config'))).toEqual([])
  } finally {
    await isolation.cleanup()
  }
}, 20000)
